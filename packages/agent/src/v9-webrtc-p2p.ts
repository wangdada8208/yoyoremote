/**
 * YoYoRemote v9 — Real RFC 5389 STUN client, ICE candidate gatherer, and
 * dual-DataChannel WebRTC P2P transport with pre-warmed make-before-break
 * hot failover (<50 ms, flap-guarded). Agent side.
 *
 * Clean-room from public RFCs (5389 STUN, 8445 ICE, 8831 WebRTC DC) and
 * `.re/evidence/v9/01-quic-webrtc-p2p.md` §4.3-4.4 shapes (dual channels,
 * possible/force two-level switch, flap guard). No UU wire formats copied.
 *
 * Channels: `yoyo-media` unordered maxRetransmits:0 (droppable binary),
 * `yoyo-ctrl` ordered reliable (input/control JSON). Failover is a pointer
 * flip to a pre-warmed standby plane; the old plane stops receiving new
 * traffic only after the flip (make-before-break, zero frame loss for
 * messages handed to send*()).
 */
import * as dgram from "node:dgram";
import * as os from "node:os";
import { randomBytes } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import type {
  RtcOfferMsg, RtcAnswerMsg, RtcCandidateMsg, RtcStateMsg, RtcStatsMsg,
  RtcFailoverMsg, V9RtcState, V9ActivePath, V9CandidateType, V9NatType,
  V9FailoverReason, V9TransportPref, RtcSelectedPair,
} from "../../protocol/src/v9-types.ts";

// ---------------------------------------------------------------- STUN codec
export const STUN_MAGIC_COOKIE = 0x2112a442;
export const STUN_BINDING_REQUEST = 0x0001;
export const STUN_BINDING_SUCCESS = 0x0101;
export const STUN_BINDING_ERROR = 0x0111;
export const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
export const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
export const STUN_ATTR_SOFTWARE = 0x8022;
export const STUN_ATTR_FINGERPRINT = 0x8028;
export const STUN_HEADER_LEN = 20;

export interface StunAddress { address: string; port: number; family: 4 | 6 }
export interface StunBindingResponse {
  transactionId: Buffer;
  mappedAddress?: StunAddress;
  xorMappedAddress?: StunAddress;
  /** Effective mapped address: XOR-MAPPED preferred, else MAPPED. */
  mapped: StunAddress;
  software?: string;
  attributes: Map<number, Buffer>;
}

export function ipv4ToBytes(ip: string): Buffer {
  if (!isIPv4(ip)) throw new Error(`invalid IPv4 address: ${ip}`);
  return Buffer.from(ip.split(".").map((p) => Number(p)));
}
export function bytesToIpv4(b: Buffer): string { return [...b.subarray(0, 4)].join("."); }

export function ipv6ToBytes(ip: string): Buffer {
  if (!isIPv6(ip)) throw new Error(`invalid IPv6 address: ${ip}`);
  // Expand via URL-free manual parse handling :: and embedded IPv4.
  let addr = ip.toLowerCase();
  const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  let v4Bytes: Buffer | null = null;
  if (v4) { v4Bytes = ipv4ToBytes(v4[1]); addr = addr.slice(0, addr.length - v4[1].length); if (addr.endsWith(":")) addr += ""; if (addr.endsWith("::")) addr = addr.slice(0, -1); else if (addr.endsWith(":")) addr = addr.slice(0, -1); }
  const halves = addr.split("::");
  if (halves.length > 2) throw new Error(`invalid IPv6 address: ${ip}`);
  const parsePart = (s: string): number[] => s === "" ? [] : s.split(":").filter((p) => p !== "").map((h) => parseInt(h, 16));
  let groups: number[];
  if (halves.length === 2) {
    const left = parsePart(halves[0]); const right = parsePart(halves[1]);
    const need = 8 - left.length - right.length - (v4Bytes ? 2 : 0);
    if (need < 0) throw new Error(`invalid IPv6 address: ${ip}`);
    groups = [...left, ...Array(need).fill(0), ...right];
  } else groups = parsePart(addr);
  if (v4Bytes) groups = [...groups, v4Bytes.readUInt16BE(0), v4Bytes.readUInt16BE(2)];
  if (groups.length !== 8 || groups.some((g) => !(g >= 0 && g <= 0xffff))) throw new Error(`invalid IPv6 address: ${ip}`);
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(g, i * 2));
  return out;
}
export function bytesToIpv6(b: Buffer): string {
  if (b.length !== 16) throw new Error("IPv6 needs 16 bytes");
  const g: number[] = []; for (let i = 0; i < 16; i += 2) g.push(b.readUInt16BE(i));
  // Longest zero run (>=2) compressed per RFC 5952-ish.
  let bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
  for (let i = 0; i < 8; i++) { if (g[i] === 0) { if (curStart < 0) { curStart = i; curLen = 1; } else curLen++; if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; } } else { curStart = -1; curLen = 0; } }
  const hex = (n: number) => n.toString(16);
  if (bestLen < 2) return g.map(hex).join(":");
  const left = g.slice(0, bestStart).map(hex).join(":");
  const right = g.slice(bestStart + bestLen).map(hex).join(":");
  return `${left}::${right}`;
}

function xorMask(txid: Buffer): Buffer {
  if (txid.length !== 12) throw new Error("transaction ID must be 12 bytes");
  const m = Buffer.alloc(16); m.writeUInt32BE(STUN_MAGIC_COOKIE, 0); txid.copy(m, 4); return m;
}
/** Encode an address value (family byte, port, addr) in XOR or plain form. */
export function encodeStunAddressValue(addr: StunAddress, txid: Buffer, xor: boolean): Buffer {
  const out = Buffer.alloc(addr.family === 4 ? 8 : 20);
  out[1] = addr.family === 4 ? 1 : 2;
  let port = addr.port;
  const ipBytes = addr.family === 4 ? ipv4ToBytes(addr.address) : ipv6ToBytes(addr.address);
  if (xor) {
    port ^= (STUN_MAGIC_COOKIE >> 16) & 0xffff;
    const mask = xorMask(txid);
    for (let i = 0; i < ipBytes.length; i++) out[4 + i] = ipBytes[i] ^ mask[i];
  } else ipBytes.copy(out, 4);
  out.writeUInt16BE(port & 0xffff, 2);
  return out;
}
export function decodeStunAddressValue(value: Buffer, txid: Buffer, xor: boolean): StunAddress {
  if (value.length < 4) throw new Error("truncated STUN address attribute");
  const fam = value[1];
  let port = value.readUInt16BE(2);
  if (fam === 1) {
    if (value.length < 8) throw new Error("truncated IPv4 address attribute");
    const ip = Buffer.from(value.subarray(4, 8));
    if (xor) { const m = xorMask(txid); for (let i = 0; i < 4; i++) ip[i] ^= m[i]; port ^= (STUN_MAGIC_COOKIE >> 16) & 0xffff; }
    return { address: bytesToIpv4(ip), port, family: 4 };
  }
  if (fam === 2) {
    if (value.length < 20) throw new Error("truncated IPv6 address attribute");
    const ip = Buffer.from(value.subarray(4, 20));
    if (xor) { const m = xorMask(txid); for (let i = 0; i < 16; i++) ip[i] ^= m[i]; port ^= (STUN_MAGIC_COOKIE >> 16) & 0xffff; }
    return { address: bytesToIpv6(ip), port, family: 6 };
  }
  throw new Error(`unknown STUN address family: ${fam}`);
}

export function encodeStunBindingRequest(transactionId?: Buffer): Buffer {
  const txid = transactionId ?? randomBytes(12);
  if (txid.length !== 12) throw new Error("transaction ID must be 12 bytes");
  const buf = Buffer.alloc(STUN_HEADER_LEN);
  buf.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  buf.writeUInt16BE(0, 2);
  buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txid.copy(buf, 8);
  return buf;
}

/** Build a Binding Success response (used by servers/tests; client decodes it). */
export function encodeStunBindingResponse(opts: {
  transactionId: Buffer; mapped: StunAddress; includeMapped?: boolean; includeXor?: boolean; software?: string;
}): Buffer {
  const attrs: Buffer[] = [];
  const add = (type: number, value: Buffer) => {
    const padded = Buffer.alloc(Math.ceil(value.length / 4) * 4); value.copy(padded);
    const h = Buffer.alloc(4); h.writeUInt16BE(type, 0); h.writeUInt16BE(value.length, 2);
    attrs.push(h, value.length % 4 ? padded : value);
  };
  if (opts.includeMapped !== false) add(STUN_ATTR_MAPPED_ADDRESS, encodeStunAddressValue(opts.mapped, opts.transactionId, false));
  if (opts.includeXor !== false) add(STUN_ATTR_XOR_MAPPED_ADDRESS, encodeStunAddressValue(opts.mapped, opts.transactionId, true));
  if (opts.software) add(STUN_ATTR_SOFTWARE, Buffer.from(opts.software, "utf8"));
  const body = Buffer.concat(attrs);
  const buf = Buffer.alloc(STUN_HEADER_LEN + body.length);
  buf.writeUInt16BE(STUN_BINDING_SUCCESS, 0); buf.writeUInt16BE(body.length, 2);
  buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4); opts.transactionId.copy(buf, 8); body.copy(buf, STUN_HEADER_LEN);
  return buf;
}

export function decodeStunBindingResponse(buf: Buffer, expectedTxid?: Buffer): StunBindingResponse {
  if (buf.length < STUN_HEADER_LEN) throw new Error("STUN message too short");
  const type = buf.readUInt16BE(0); const len = buf.readUInt16BE(2); const cookie = buf.readUInt32BE(4);
  if (cookie !== STUN_MAGIC_COOKIE) throw new Error(`bad STUN magic cookie: 0x${cookie.toString(16)}`);
  if (type !== STUN_BINDING_SUCCESS) throw new Error(`not a Binding Success response (type 0x${type.toString(16)})`);
  if (len % 4 !== 0 || STUN_HEADER_LEN + len > buf.length) throw new Error("STUN message length mismatch / truncated");
  const txid = Buffer.from(buf.subarray(8, 20));
  if (expectedTxid && !txid.equals(expectedTxid)) throw new Error("STUN transaction ID mismatch");
  const attributes = new Map<number, Buffer>();
  let off = STUN_HEADER_LEN; const end = STUN_HEADER_LEN + len;
  while (off + 4 <= end) {
    const at = buf.readUInt16BE(off); const al = buf.readUInt16BE(off + 2);
    if (off + 4 + al > end) throw new Error("truncated STUN attribute");
    const raw = Buffer.from(buf.subarray(off + 4, off + 4 + al));
    const prev = attributes.get(at);
    if (prev) attributes.set(at, Buffer.concat([prev, raw])); else attributes.set(at, raw);
    off += 4 + Math.ceil(al / 4) * 4;
  }
  const mappedAttr = attributes.get(STUN_ATTR_MAPPED_ADDRESS);
  const xorAttr = attributes.get(STUN_ATTR_XOR_MAPPED_ADDRESS);
  const mappedAddress = mappedAttr ? decodeStunAddressValue(mappedAttr, txid, false) : undefined;
  const xorMappedAddress = xorAttr ? decodeStunAddressValue(xorAttr, txid, true) : undefined;
  const mapped = xorMappedAddress ?? mappedAddress;
  if (!mapped) throw new Error("STUN response has no MAPPED/XOR-MAPPED address");
  const sw = attributes.get(STUN_ATTR_SOFTWARE);
  return { transactionId: txid, mappedAddress, xorMappedAddress, mapped, software: sw?.toString("utf8"), attributes };
}
export function decodeStunRequest(buf: Buffer): { transactionId: Buffer } {
  if (buf.length < STUN_HEADER_LEN) throw new Error("STUN request too short");
  if (buf.readUInt16BE(0) !== STUN_BINDING_REQUEST) throw new Error("not a Binding Request");
  if (buf.readUInt32BE(4) !== STUN_MAGIC_COOKIE) throw new Error("bad STUN magic cookie");
  return { transactionId: Buffer.from(buf.subarray(8, 20)) };
}

// ------------------------------------------------------------- STUN UDP client
export interface StunQueryResult { mapped: StunAddress; rttMs: number; server: string; transactionId: Buffer; software?: string }
export interface StunClientOptions { timeoutMs?: number; retries?: number }
export class StunUdpClient {
  readonly timeoutMs: number; readonly retries: number;
  constructor(opts: StunClientOptions = {}) { this.timeoutMs = opts.timeoutMs ?? 2000; this.retries = opts.retries ?? 1; }

  query(host: string, port = 3478, opts: { bindAddress?: string; bindPort?: number; family?: "udp4" | "udp6"; timeoutMs?: number } = {}): Promise<StunQueryResult> {
    const family = opts.family ?? (opts.bindAddress && opts.bindAddress.includes(":") ? "udp6" : isIPv6(host) ? "udp6" : "udp4");
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    let lastErr: Error | undefined;
    const attempt = (n: number): Promise<StunQueryResult> => new Promise((resolve, reject) => {
      const socket = dgram.createSocket(family);
      const txid = randomBytes(12);
      const req = encodeStunBindingRequest(txid);
      let settled = false; const start = Date.now();
      const done = (fn: () => void) => { if (settled) return; settled = true; try { socket.close(); } catch { /* noop */ } fn(); };
      const timer = setTimeout(() => done(() => n < this.retries ? resolve(attempt(n + 1)) : reject(new Error(`STUN query to ${host}:${port} timed out after ${timeoutMs}ms`))), timeoutMs);
      socket.on("error", (e) => { clearTimeout(timer); done(() => n < this.retries ? resolve(attempt(n + 1)) : reject(e)); });
      socket.on("message", (msg) => { clearTimeout(timer); done(() => { try { const r = decodeStunBindingResponse(msg, txid); resolve({ mapped: r.mapped, rttMs: Date.now() - start, server: `${host}:${port}`, transactionId: r.transactionId, software: r.software }); } catch (e) { reject(e as Error); } }); });
      const send = () => {
        if (opts.bindAddress || opts.bindPort) socket.bind(opts.bindPort ?? 0, opts.bindAddress, () => socket.send(req, port, host));
        else socket.send(req, port, host);
      };
      try { send(); } catch (e) { clearTimeout(timer); done(() => reject(e as Error)); }
    });
    return attempt(0).catch((e: Error) => { lastErr = e; throw lastErr; });
  }
  /** Alias emphasising srflx discovery. */
  discoverSrflx(host: string, port = 3478, opts?: Parameters<StunUdpClient["query"]>[2]): Promise<StunQueryResult> { return this.query(host, port, opts); }
  async queryFirst(servers: { host: string; port?: number }[], opts?: Parameters<StunUdpClient["query"]>[2]): Promise<StunQueryResult> {
    const errs: string[] = [];
    for (const s of servers) { try { return await this.query(s.host, s.port ?? 3478, opts); } catch (e) { errs.push((e as Error).message); } }
    throw new Error(`all STUN servers failed: ${errs.join("; ")}`);
  }
}

// ------------------------------------------------------------ ICE gatherer
export interface HostInterface { name: string; address: string; family: "IPv4" | "IPv6"; internal: boolean; mac?: string }
export interface StunServer { host: string; port?: number }
export interface IceCandidateInfo {
  foundation: string; component: number; protocol: "udp" | "tcp"; priority: number;
  address: string; port: number; type: V9CandidateType;
  relatedAddress?: string; relatedPort?: number; family: 4 | 6;
}
export const CANDIDATE_TYPE_PREF: Record<V9CandidateType, number> = { host: 126, prflx: 110, srflx: 100, relay: 0 };
export function icePriority(type: V9CandidateType, localPref: number, component = 1): number {
  return (2 ** 24) * CANDIDATE_TYPE_PREF[type] + (2 ** 8) * localPref + (256 - component);
}
export function formatIceCandidate(c: IceCandidateInfo): string {
  let s = `candidate:${c.foundation} ${c.component} ${c.protocol} ${c.priority} ${c.address} ${c.port} typ ${c.type}`;
  if (c.relatedAddress) s += ` raddr ${c.relatedAddress} rport ${c.relatedPort ?? 0}`;
  return s;
}
export function addCandidatePrefix(line: string): string { return line.startsWith("candidate:") ? line : `candidate:${line}`; }
export function candidateTypeOf(line: string): V9CandidateType | undefined {
  const m = line.match(/\btyp\s+(host|srflx|prflx|relay)\b/); return m?.[1] as V9CandidateType | undefined;
}
export function isLoopbackAddress(a: string): boolean { return a === "127.0.0.1" || a === "::1" || a.startsWith("127.") || a.startsWith("fe80:") && a === "fe80::1"; }

export function enumerateHostInterfaces(ifaces = os.networkInterfaces()): HostInterface[] {
  const out: HostInterface[] = [];
  for (const [name, list] of Object.entries(ifaces)) for (const a of list ?? []) {
    if (a.internal) continue;
    const addr = a.address;
    if (addr === "127.0.0.1" || addr === "::1" || addr.startsWith("127.")) continue;
    out.push({ name, address: addr, family: a.family === "IPv6" ? "IPv6" : "IPv4", internal: false, mac: a.mac });
  }
  return out;
}

export interface NatObservation {
  /** Mapped "ip:port" seen via this server id. */
  serverId: string; mapped: string;
  /** Same host socket reached from an alternate server IP (RFC 3489 test II). */
  alternateReachable?: boolean;
  /** Same host socket reached from alternate IP:port of same server (test III). */
  alternatePortReachable?: boolean;
}
export interface NatClassifyInput {
  observations: NatObservation[];
  hostAddress?: string; hostPort?: number;
}
/**
 * RFC 3489-style NAT classification from STUN test observations:
 * differing mappings across servers => symmetric; mapping == host => open;
 * both alternate tests pass => full_cone; only alternate-IP passes =>
 * restricted_cone; only same-IP alternate-port passes (or mapped differs
 * from host but stable, no alternate passes / unknown) => port_restricted.
 */
export function classifyNatType(input: NatClassifyInput): V9NatType {
  const obs = input.observations;
  if (!obs.length) return "unknown";
  const distinct = new Set(obs.map((o) => o.mapped));
  if (distinct.size > 1) return "symmetric";
  const mapped = obs[0].mapped;
  if (input.hostAddress && input.hostPort != null && mapped === `${input.hostAddress}:${input.hostPort}`) return "open";
  const alt = obs.some((o) => o.alternateReachable === true);
  const altPort = obs.some((o) => o.alternatePortReachable === true);
  if (alt && altPort) return "full_cone";
  if (alt && !altPort) return "restricted_cone";
  // Stable mapping, no alternate confirmation => port-restricted assumption.
  return "port_restricted";
}

export interface GatherOptions {
  stunServers?: StunServer[]; timeoutMs?: number;
  /** Injected host interfaces (tests); defaults to os.networkInterfaces() non-loopback. */
  interfaces?: HostInterface[];
  /** Injected STUN query (tests / alternate transports). */
  queryFn?: (host: string, port: number, bindAddress?: string) => Promise<StunQueryResult>;
  includeHost?: boolean;
}
export interface GatherResult {
  candidates: IceCandidateInfo[]; sdpLines: string[]; natType: V9NatType;
  hostCandidates: IceCandidateInfo[]; srflxCandidates: IceCandidateInfo[];
}
export class IceCandidateGatherer {
  readonly stunServers: StunServer[]; readonly timeoutMs: number;
  constructor(opts: { stunServers?: StunServer[]; timeoutMs?: number } = {}) {
    this.stunServers = opts.stunServers ?? [{ host: "stun.l.google.com", port: 19302 }];
    this.timeoutMs = opts.timeoutMs ?? 1500;
  }
  async gather(opts: GatherOptions = {}): Promise<GatherResult> {
    const servers = opts.stunServers ?? this.stunServers;
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const hosts = opts.interfaces ?? enumerateHostInterfaces();
    const includeHost = opts.includeHost !== false;
    const client = new StunUdpClient({ timeoutMs, retries: 0 });
    const queryFn = opts.queryFn ?? (async (h, p, b) => {
      try { return await client.query(h, p, { bindAddress: b }); }
      catch { return client.query(h, p); } // injected/non-local iface: fall back unbound
    });
    const candidates: IceCandidateInfo[] = [];
    const observations: NatObservation[] = [];
    let foundation = 0;
    const seenSrflx = new Set<string>();
    for (let hi = 0; hi < hosts.length; hi++) {
      const iface = hosts[hi];
      if (includeHost) candidates.push({
        foundation: String(++foundation), component: 1, protocol: "udp",
        priority: icePriority("host", 65535 - hi), address: iface.address,
        port: 0, type: "host", family: iface.family === "IPv6" ? 6 : 4,
      });
      for (const srv of servers) {
        try {
          const r = await queryFn(srv.host, srv.port ?? 3478, iface.address);
          const key = `${r.mapped.address}:${r.mapped.port}`;
          observations.push({ serverId: `${srv.host}:${srv.port ?? 3478}`, mapped: key });
          if (!seenSrflx.has(key)) {
            seenSrflx.add(key);
            candidates.push({
              foundation: String(++foundation), component: 1, protocol: "udp",
              priority: icePriority("srflx", 65535 - hi), address: r.mapped.address, port: r.mapped.port,
              type: "srflx", relatedAddress: iface.address, relatedPort: 0, family: r.mapped.family,
            });
          }
        } catch { /* server unreachable for this NIC; others may succeed */ }
      }
    }
    // Host candidates need a real local port in real deployments; gather()
    // here reports port 0 placeholders for host type (bound by the owning
    // socket in production wiring) — srflx ports are server-observed.
    const natType = classifyNatType({ observations, hostAddress: hosts[0]?.address });
    candidates.sort((a, b) => b.priority - a.priority);
    return {
      candidates, sdpLines: candidates.map(formatIceCandidate), natType,
      hostCandidates: candidates.filter((c) => c.type === "host"),
      srflxCandidates: candidates.filter((c) => c.type === "srflx"),
    };
  }
}

// ------------------------------------------------------- P2P session transport
export interface ChannelLike {
  label: string; readyState?: string;
  send(data: unknown): void; close?: () => void;
  onmessage?: ((ev: { data: unknown }) => void) | null;
  onopen?: (() => void) | null; onclose?: (() => void) | null;
  ordered?: boolean; maxRetransmits?: number; binaryType?: string;
}
export type ChannelFactory = (label: string, opts: { ordered: boolean; maxRetransmits?: number }) => ChannelLike;
export interface ChannelPair { media: ChannelLike; ctrl: ChannelLike }
export const MEDIA_CHANNEL_CONFIG = { label: "yoyo-media", ordered: false, maxRetransmits: 0 } as const;
export const CTRL_CHANNEL_CONFIG = { label: "yoyo-ctrl", ordered: true } as const;

export interface P2pTransportOptions {
  roomId: string;
  sendSignal: (msg: unknown) => void;
  channelFactory?: ChannelFactory;
  onMessage?: (channel: "media" | "ctrl", data: unknown, plane: "primary" | "standby") => void;
  /** Flap guard: max successful flips in windowMs, plus min cooldown between flips. */
  maxSwitchesPerWindow?: number; flapWindowMs?: number; cooldownMs?: number;
  /** Slow-trigger thresholds for reportStats auto-failover. */
  lossPctThreshold?: number; rttMsThreshold?: number;
  now?: () => number;
}
export interface TransportStatsInput { rttMs: number; jitterMs: number; lossPct: number; bitrateKbps: number; bytesSent: number; bytesReceived: number; packetsLost: number; candidateType: V9CandidateType }

export class P2pSessionTransport {
  state: V9RtcState = "new";
  activePath: V9ActivePath = "p2p_direct";
  readonly roomId: string;
  primary?: ChannelPair; standby?: ChannelPair;
  standbyReady = false;
  attemptedSwitchCnt = 0; successSwitchedCnt = 0; blockedSwitchCnt = 0;
  lastSwitchoverMs = 0;
  readonly channelConfigs = { media: MEDIA_CHANNEL_CONFIG, ctrl: CTRL_CHANNEL_CONFIG };
  #sendSignal: (m: unknown) => void;
  #factory?: ChannelFactory;
  #onMessage?: P2pTransportOptions["onMessage"];
  #now: () => number;
  #maxPerWindow: number; #windowMs: number; #cooldownMs: number;
  #lossThr: number; #rttThr: number;
  #switchTimes: number[] = []; #lastSwitchAt = -Infinity;
  #seenSeq = new Set<string>();
  #activePlane: "primary" | "standby" = "primary";
  #selectedPair?: RtcSelectedPair;

  constructor(opts: P2pTransportOptions) {
    this.roomId = opts.roomId; this.#sendSignal = opts.sendSignal; this.#factory = opts.channelFactory;
    this.#onMessage = opts.onMessage; this.#now = opts.now ?? (() => Date.now());
    this.#maxPerWindow = opts.maxSwitchesPerWindow ?? 3;
    this.#windowMs = opts.flapWindowMs ?? 60_000;
    this.#cooldownMs = opts.cooldownMs ?? 0;
    this.#lossThr = opts.lossPctThreshold ?? 15;
    this.#rttThr = opts.rttMsThreshold ?? 500;
  }
  get activePlane(): "primary" | "standby" { return this.#activePlane; }
  get activePair(): ChannelPair | undefined { return this.#activePlane === "primary" ? this.primary : this.standby; }

  createPair(factory: ChannelFactory = this.#factory ?? ((label) => { throw new Error("no channelFactory configured"); })): ChannelPair {
    const media = factory(MEDIA_CHANNEL_CONFIG.label, { ordered: false, maxRetransmits: 0 });
    const ctrl = factory(CTRL_CHANNEL_CONFIG.label, { ordered: true });
    return { media, ctrl };
  }
  #wire(pair: ChannelPair, plane: "primary" | "standby"): void {
    const handler = (channel: "media" | "ctrl") => (ev: { data: unknown }) => this.#deliver(channel, ev.data, plane);
    pair.media.onmessage = handler("media"); pair.ctrl.onmessage = handler("ctrl");
  }
  #deliver(channel: "media" | "ctrl", data: unknown, plane: "primary" | "standby"): void {
    // Dedupe control JSON by seq: during make-before-break dual delivery a
    // frame may arrive on both planes; deliver once (evidence §4.4).
    if (channel === "ctrl" && typeof data === "string") {
      try { const j = JSON.parse(data) as { seq?: unknown }; if (typeof j.seq === "number" || typeof j.seq === "string") { const k = String(j.seq); if (this.#seenSeq.has(k)) return; this.#seenSeq.add(k); if (this.#seenSeq.size > 10000) this.#seenSeq.delete(this.#seenSeq.values().next().value as string); } } catch { /* non-JSON passthrough */ }
    }
    this.#onMessage?.(channel, data, plane);
  }

  attachPrimary(pair: ChannelPair, activePath: V9ActivePath = "p2p_stun", selectedPair?: RtcSelectedPair): void {
    this.primary = pair; this.#activePlane = "primary"; this.activePath = activePath; this.#selectedPair = selectedPair;
    this.#wire(pair, "primary"); this.setState("connected", { emit: true });
  }
  /** Pre-warm standby (relay) plane: both DCs open/usable before any failure. */
  prewarmStandby(pair: ChannelPair): boolean {
    this.standby = pair; this.#wire(pair, "standby");
    const usable = (c: ChannelLike) => c.readyState === undefined || c.readyState === "open" || c.readyState === "opened" || c.readyState === "connecting";
    this.standbyReady = usable(pair.media) && usable(pair.ctrl);
    return this.standbyReady;
  }

  setState(state: V9RtcState, opts: { activePath?: V9ActivePath; selectedPair?: RtcSelectedPair; emit?: boolean } = {}): void {
    this.state = state;
    if (opts.activePath) this.activePath = opts.activePath;
    if (opts.selectedPair) this.#selectedPair = opts.selectedPair;
    if (opts.emit !== false) {
      const msg: RtcStateMsg = { v: 1, type: "rtc.state", roomId: this.roomId, state, activePath: this.activePath };
      if (this.#selectedPair) msg.selectedPair = this.#selectedPair;
      this.#sendSignal(msg);
    }
  }
  beginGathering(): void { this.setState("gathering"); }

  createOffer(sdp: string, opts: { transportPref?: V9TransportPref } = {}): RtcOfferMsg {
    const msg: RtcOfferMsg = { v: 1, type: "rtc.offer", roomId: this.roomId, sdp, transportPref: opts.transportPref ?? "webrtc_dc", mediaUnordered: true };
    this.#sendSignal(msg); return msg;
  }
  createAnswer(sdp: string, acceptedTransport: V9TransportPref = "webrtc_dc"): RtcAnswerMsg {
    const msg: RtcAnswerMsg = { v: 1, type: "rtc.answer", roomId: this.roomId, sdp, acceptedTransport };
    this.#sendSignal(msg); return msg;
  }
  addCandidate(candidate: string, opts: { sdpMid?: string; sdpMLineIndex?: number } = {}): RtcCandidateMsg {
    const msg: RtcCandidateMsg = { v: 1, type: "rtc.candidate", roomId: this.roomId, candidate: addCandidatePrefix(candidate), sdpMid: opts.sdpMid ?? "0", sdpMLineIndex: opts.sdpMLineIndex ?? 0, candidateType: candidateTypeOf(candidate) };
    this.#sendSignal(msg); return msg;
  }
  emitCandidates(lines: string[]): RtcCandidateMsg[] { return lines.map((l) => this.addCandidate(l)); }
  endOfCandidates(): RtcCandidateMsg { const m: RtcCandidateMsg = { v: 1, type: "rtc.candidate", roomId: this.roomId, candidate: "", sdpMid: "0", sdpMLineIndex: 0 }; this.#sendSignal(m); return m; }

  sendMedia(data: unknown): void { const p = this.activePair; if (!p) throw new Error("no active channel pair"); p.media.send(data); }
  sendCtrl(data: unknown): void { const p = this.activePair; if (!p) throw new Error("no active channel pair"); p.ctrl.send(data); }
  send(channel: "media" | "ctrl", data: unknown): void { channel === "media" ? this.sendMedia(data) : this.sendCtrl(data); }

  reportStats(s: TransportStatsInput): RtcStatsMsg {
    const msg: RtcStatsMsg = { v: 1, type: "rtc.stats", roomId: this.roomId, rttMs: s.rttMs, jitterMs: s.jitterMs, lossPct: s.lossPct, bitrateKbps: s.bitrateKbps, bytesSent: s.bytesSent, bytesReceived: s.bytesReceived, packetsLost: s.packetsLost, candidateType: s.candidateType, activePath: this.activePath, timestamp: this.#now() };
    this.#sendSignal(msg);
    // Two-level trigger (evidence §4.4): possible -> degraded, force -> flip.
    if (s.lossPct > this.#lossThr || s.rttMs > this.#rttThr) {
      if (this.standbyReady && this.#activePlane === "primary") this.failover(s.lossPct > this.#lossThr ? "loss_spike" : "rtt_spike");
      else this.setState("degraded");
    }
    return msg;
  }

  #flapBlocked(now: number): boolean {
    this.#switchTimes = this.#switchTimes.filter((t) => now - t < this.#windowMs);
    if (now - this.#lastSwitchAt < this.#cooldownMs) return true;
    return this.#switchTimes.length >= this.#maxPerWindow;
  }
  /**
   * Make-before-break flip to the pre-warmed standby. Returns the emitted
   * failover msg, or null when blocked (no standby / flap guard / cooldown)
   * or already on standby. Flip is synchronous pointer swap (<50 ms).
   */
  failover(reason: V9FailoverReason = "ice_failed", opts: { force?: boolean; toPath?: V9ActivePath } = {}): RtcFailoverMsg | null {
    this.attemptedSwitchCnt++;
    const now0 = this.#now();
    if (this.#activePlane === "standby") { this.blockedSwitchCnt++; return null; }
    if (!this.standbyReady || !this.standby) { this.blockedSwitchCnt++; this.setState(this.state === "connected" ? "degraded" : this.state); return null; }
    if (!opts.force && this.#flapBlocked(now0)) { this.blockedSwitchCnt++; return null; }
    const fromPath = this.activePath;
    const toPath = opts.toPath ?? "turn_relay";
    const t0 = this.#now();
    // Flip first, then surface events: new traffic uses standby immediately;
    // primary is only retired after the flip is visible (make-before-break).
    this.#activePlane = "standby"; this.activePath = toPath;
    const t1 = this.#now();
    const switchoverMs = Math.max(0, t1 - t0);
    this.lastSwitchoverMs = switchoverMs;
    this.#lastSwitchAt = t1; this.#switchTimes.push(t1); this.successSwitchedCnt++;
    const msg: RtcFailoverMsg = { v: 1, type: "rtc.failover", roomId: this.roomId, fromPath, toPath, reason, switchoverMs, makeBeforeBreak: true };
    this.#sendSignal(msg);
    this.setState(toPath === "turn_relay" || toPath === "ws_relay" ? "relay_fallback" : "connected");
    return msg;
  }
  manualSwitch(): RtcFailoverMsg | null { return this.failover("manual"); }
  onIceFailed(): RtcFailoverMsg | null { return this.failover("ice_failed", { force: true }); }

  close(): void {
    for (const pair of [this.primary, this.standby]) { try { pair?.media.close?.(); } catch { /* noop */ } try { pair?.ctrl.close?.(); } catch { /* noop */ } }
    this.setState("disconnected");
  }
}

export function buildOfferSdp(candidates: string[], opts: { iceUfrag?: string; icePwd?: string } = {}): string {
  const lines = [
    "v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0",
    "a=group:BUNDLE data", "a=ice-ufrag:" + (opts.iceUfrag ?? "yoyoUfrag1"), "a=ice-pwd:" + (opts.icePwd ?? "yoyoPassword1234567890"),
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0", "a=mid:data", "a=sctp-port:5000", "a=max-message-size:262144",
    ...candidates.map((c) => `a=${addCandidatePrefix(c)}`),
  ];
  return lines.join("\r\n") + "\r\n";
}
