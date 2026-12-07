/**
 * v5 multi-node relay governance (UU-style `relay_ins_type` /
 * `manual_switch_relay_enabled` / `signal_server_url_list`, see
 * docs/re-deep-audit-v3.md finding F7).
 *
 * A zero-dependency `RelayPool` that tracks a set of relay nodes across
 * regions and picks the best one per session:
 *
 *  - EWMA-smoothed RTT (alpha = 0.3) from periodic probes.
 *  - Load-aware scoring: `effective = rttMs * (1 + loadRatio) / weight`
 *    where `loadRatio = activeSessions / capacity` (capped at 1).
 *  - Per-node circuit breaker: `circuitFailureThreshold` consecutive probe
 *    failures open the circuit for `circuitCooldownMs`, then it half-opens
 *    automatically so a fresh probe can recover the node.
 *  - Manual pinning (`preferredId`) with graceful failover when the pinned
 *    node degrades, plus a `preferredRegion` affinity bonus (score x 0.8,
 *    i.e. a 20% bonus for that region).
 *  - `listNodes()` produces a clean, serializable snapshot suitable for the
 *    `/api/v1/echo_server` status endpoint.
 */

/** Static configuration of one relay node (mirrors `signal_server_url_list`). */
export interface RelayNodeConfig {
  /** stable unique id, e.g. "relay-tokyo-1" */
  id: string;
  /** geographic/logical region tag, e.g. "ap-tokyo", "cn-shanghai", "us-west" */
  region: string;
  /** host:port or bare host of the relay endpoint */
  host: string;
  /** transport protocol of the relay endpoint */
  protocol: "ws" | "wss" | "quic";
  /** max concurrent sessions before the load penalty saturates (default 100) */
  capacity?: number;
  /** scheduling weight multiplier, 1 = neutral (default 1) */
  weight?: number;
}

/** Live per-node state maintained by the pool. */
export interface RelayNodeState extends RelayNodeConfig {
  /** true while probes succeed and the circuit is not tripped */
  healthy: boolean;
  /** EWMA-smoothed round-trip time in ms (0 until first successful probe) */
  rttMs: number;
  /** sessions currently routed through this node */
  activeSessions: number;
  /** consecutive probe failures (reset on any success) */
  consecutiveFailures: number;
  /** epoch ms until which the circuit breaker is open (0 = closed) */
  circuitOpenUntil: number;
  /** epoch ms of the most recent probe result */
  lastCheckedAt: number;
}

export interface RelayPoolOptions {
  nodes?: RelayNodeConfig[];
  /** consecutive failures that trip the circuit (default 3) */
  circuitFailureThreshold?: number;
  /** circuit cooldown in ms before half-open retry (default 30_000) */
  circuitCooldownMs?: number;
}

export interface SelectOptions {
  /** manual pin (`manual_switch_relay_enabled`); used when healthy */
  preferredId?: string;
  /** region that gets a 20% score bonus */
  preferredRegion?: string;
  /** epoch ms override (defaults to Date.now()); also drives half-open logic */
  now?: number;
}

const EWMA_ALPHA = 0.3;
const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;
const DEFAULT_CAPACITY = 100;
const DEFAULT_WEIGHT = 1;
const REGION_BONUS_FACTOR = 0.8; // 20% score reduction for the preferred region

export class RelayPool {
  private readonly nodes = new Map<string, RelayNodeState>();
  private readonly circuitFailureThreshold: number;
  private readonly circuitCooldownMs: number;

  constructor(options: RelayPoolOptions = {}) {
    this.circuitFailureThreshold = Math.max(
      1,
      options.circuitFailureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
    );
    this.circuitCooldownMs = Math.max(0, options.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS);
    for (const cfg of options.nodes ?? []) this.registerNode(cfg);
  }

  /** Add (or replace) a node; returns a snapshot of its initial state. */
  registerNode(cfg: RelayNodeConfig): RelayNodeState {
    if (!cfg || typeof cfg.id !== "string" || cfg.id.length === 0) {
      throw new Error("RelayPool: node id must be a non-empty string");
    }
    const state: RelayNodeState = {
      ...cfg,
      capacity: cfg.capacity ?? DEFAULT_CAPACITY,
      weight: cfg.weight ?? DEFAULT_WEIGHT,
      healthy: true,
      rttMs: 0,
      activeSessions: 0,
      consecutiveFailures: 0,
      circuitOpenUntil: 0,
      lastCheckedAt: 0,
    };
    this.nodes.set(cfg.id, state);
    return { ...state };
  }

  /** Remove a node. Returns true when a node was removed. */
  removeNode(id: string): boolean {
    return this.nodes.delete(id);
  }

  /**
   * Record one probe result for a node.
   *
   * Success: EWMA-smooth the RTT (`rtt = (1-alpha)*rtt + alpha*sample`),
   * reset `consecutiveFailures`, close the circuit, mark healthy.
   * Failure: increment `consecutiveFailures`; once the threshold is reached
   * the circuit opens for `circuitCooldownMs` and the node is unhealthy.
   * Unknown ids are ignored.
   */
  recordProbe(id: string, rttMs: number, ok: boolean, now: number = Date.now()): void {
    const node = this.nodes.get(id);
    if (!node) return;
    node.lastCheckedAt = now;
    if (ok) {
      const sample = Number.isFinite(rttMs) && rttMs >= 0 ? rttMs : 0;
      node.rttMs = node.rttMs > 0 ? (1 - EWMA_ALPHA) * node.rttMs + EWMA_ALPHA * sample : sample;
      node.consecutiveFailures = 0;
      node.circuitOpenUntil = 0;
      node.healthy = true;
    } else {
      node.consecutiveFailures += 1;
      if (node.consecutiveFailures >= this.circuitFailureThreshold) {
        node.circuitOpenUntil = now + this.circuitCooldownMs;
        node.healthy = false;
      }
    }
  }

  /**
   * Pick a node for a new session.
   *
   * Order of preference:
   *  1. `preferredId` (manual pin) when it is healthy with a closed circuit.
   *  2. Among healthy, circuit-closed nodes: lowest effective score
   *     `rttMs * (1 + loadRatio) / weight`, with `preferredRegion` nodes
   *     getting a 20% bonus; expired circuits are half-opened on the fly.
   *  3. Fallback: least-failed node overall (so traffic keeps flowing while
   *     every node is degraded).
   * Returns null when the pool is empty.
   */
  select(opts: SelectOptions = {}): RelayNodeState | null {
    const now = opts.now ?? Date.now();

    // Half-open expired circuits so recovered nodes become selectable again.
    for (const node of this.nodes.values()) {
      if (node.circuitOpenUntil > 0 && now >= node.circuitOpenUntil) {
        node.circuitOpenUntil = 0;
        node.consecutiveFailures = 0;
        node.healthy = true;
      }
    }

    if (this.nodes.size === 0) return null;

    // 1) Manual pin wins when usable.
    if (opts.preferredId) {
      const pinned = this.nodes.get(opts.preferredId);
      if (pinned && this.isSelectable(pinned)) return { ...pinned };
    }

    // 2) Best healthy candidate by effective score.
    let best: RelayNodeState | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const node of this.nodes.values()) {
      if (!this.isSelectable(node)) continue;
      const score = this.effectiveScore(node, opts.preferredRegion);
      if (score < bestScore) {
        bestScore = score;
        best = node;
      }
    }
    if (best) return { ...best };

    // 3) Degraded pool: least-failed node (ties: fewer sessions, then lower rtt).
    let fallback: RelayNodeState | null = null;
    for (const node of this.nodes.values()) {
      if (
        !fallback ||
        node.consecutiveFailures < fallback.consecutiveFailures ||
        (node.consecutiveFailures === fallback.consecutiveFailures &&
          (node.activeSessions < fallback.activeSessions ||
            (node.activeSessions === fallback.activeSessions && node.rttMs < fallback.rttMs)))
      ) {
        fallback = node;
      }
    }
    return fallback ? { ...fallback } : null;
  }

  /** Update a node's current session load (clamped to >= 0). */
  setLoad(id: string, activeSessions: number): void {
    const node = this.nodes.get(id);
    if (!node) return;
    node.activeSessions = Number.isFinite(activeSessions) && activeSessions > 0 ? activeSessions : 0;
  }

  /** Serializable snapshot of every node (for `/api/v1/echo_server`). */
  listNodes(now: number = Date.now()): RelayNodeState[] {
    return [...this.nodes.values()].map((node) => ({
      ...node,
      healthy: this.isSelectable(node, now),
    }));
  }

  // --- internals -----------------------------------------------------------

  /** A node can receive traffic when healthy and its circuit is closed. */
  private isSelectable(node: RelayNodeState, now: number = Date.now()): boolean {
    return node.healthy && node.circuitOpenUntil <= now;
  }

  /** rtt scaled by load ratio and (optionally) the region affinity bonus. */
  private effectiveScore(node: RelayNodeState, preferredRegion?: string): number {
    const capacity = node.capacity && node.capacity > 0 ? node.capacity : DEFAULT_CAPACITY;
    const loadRatio = Math.min(1, Math.max(0, node.activeSessions) / capacity);
    const weight = node.weight && node.weight > 0 ? node.weight : DEFAULT_WEIGHT;
    const regionFactor =
      preferredRegion && node.region === preferredRegion ? REGION_BONUS_FACTOR : 1;
    return (node.rttMs * (1 + loadRatio) * regionFactor) / weight;
  }
}
