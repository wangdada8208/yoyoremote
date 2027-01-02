/**
 * Room engine: multi-viewer rooms with 1 active controller + N spectators,
 * control-mode switching, guest assistance via invite tokens, and an
 * optional owner-confirmation flow.
 *
 * A Room pairs exactly one agent (被控端) with many controllers (控制端).
 * `controller` is the socket currently allowed to send input; every other
 * attached controller is a viewer/spectator.
 */
import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";
import { classifyDisconnectReason, type Quality, type RoomMeta } from "@yoyoremote/protocol";

export type MemberRole = "controller" | "viewer";

export interface RoomMember {
  id: string;
  name: string;
  role: MemberRole;
  /** unique socket key (assigned in hub) */
  wsId: string;
  ws: WebSocket;
  /** True when attached via addController (eligible for default fallback promotion);
   *  false for explicit read-only viewers attached via addViewer. */
  promotable?: boolean;
}

export interface Room {
  id: string;
  deviceId: string;
  deviceName: string;
  owner: string;
  quality: Quality;
  /** active controller socket (input allowed); null when nobody controls */
  controller: WebSocket | null;
  controllerId: string | null;
  /** all attached controllers incl. the active one */
  members: Map<string, RoomMember>;
  agent: WebSocket | null;
  createdAt: number;
  frameCount: number;
  inputCount: number;
}

export interface InviteInfo {
  token: string;
  code: string;
  deviceId: string;
  ownerId: string;
  roomId: string | null;
  createdAt: number;
  expiresAt: number;
  requiresConfirmation: boolean;
  used: boolean;
}

let seq = 0;

export function newMemberId(): string {
  // CSPRNG id (V13-11): keep the `m<seq>_<rand>` shape, drop Math.random.
  return `m${++seq}_${randomBytes(4).toString("hex")}`;
}

export interface PendingConfirm {
  guestId: string;
  roomId: string;
  guestName: string;
  code: string;
  at: number;
}

export class RoomRegistry {
  private rooms = new Map<string, Room>();
  /** deviceId -> active room id (one live room per device) */
  private byDevice = new Map<string, string>();
  private invites = new Map<string, InviteInfo>();
  /** guestId -> pending confirmation request awaiting owner/agent reply */
  private pendingConfirm = new Map<string, PendingConfirm>();

  // ---------------------------------------------------------------- rooms

  create(deviceId: string, deviceName: string, owner: string, quality: Quality = "hd"): Room {
    const existing = this.byDevice.get(deviceId);
    if (existing) this.end(existing, "replaced by new session");
    const s: Room = {
      id: randomId(),
      deviceId,
      deviceName,
      owner,
      quality,
      controller: null,
      controllerId: null,
      members: new Map(),
      agent: null,
      createdAt: Date.now(),
      frameCount: 0,
      inputCount: 0,
    };
    this.rooms.set(s.id, s);
    this.byDevice.set(deviceId, s.id);
    return s;
  }

  get(id: string): Room | null {
    return this.rooms.get(id) ?? null;
  }

  byAgent(agentSocket: WebSocket): Room | null {
    for (const s of this.rooms.values()) {
      if (s.agent === agentSocket) return s;
    }
    return null;
  }

  getByDevice(deviceId: string): Room | null {
    const id = this.byDevice.get(deviceId);
    return id ? this.rooms.get(id) ?? null : null;
  }

  /** Rooms whose agent socket is `ws` (multi-room safety). */
  roomsOfAgent(agentSocket: WebSocket): Room[] {
    return [...this.rooms.values()].filter((s) => s.agent === agentSocket);
  }

  roomsOfController(ws: WebSocket): Room[] {
    return [...this.rooms.values()].filter((s) => s.members.has(wsId(ws)));
  }

  // ------------------------------------------------------------ membership

  /**
   * Attach a controller socket to a room. First attach becomes the active
   * controller; later attaches join as viewers. Returns the member record.
   */
  addController(room: Room, ws: WebSocket, name: string): RoomMember {
    const id = newMemberId();
    const key = wsId(ws);
    const isFirst = room.members.size === 0 || room.controller === null;
    const member: RoomMember = { id, name, role: isFirst ? "controller" : "viewer", wsId: key, ws, promotable: true };
    room.members.set(key, member);
    if (isFirst) {
      room.controller = ws;
      room.controllerId = id;
    }
    return member;
  }

  /** Attach as an explicit guest viewer (used by invite-token joins). */
  addViewer(room: Room, ws: WebSocket, name: string): RoomMember {
    const id = newMemberId();
    const key = wsId(ws);
    const member: RoomMember = { id, name, role: "viewer", wsId: key, ws, promotable: false };
    room.members.set(key, member);
    return member;
  }

  meta(room: Room, width: number, height: number): RoomMeta {
    return {
      roomId: room.id,
      deviceId: room.deviceId,
      deviceName: room.deviceName,
      width,
      height,
      quality: room.quality,
    };
  }

  countRooms(): number {
    return this.rooms.size;
  }

  /** Promote a member to the active controller (handover). */
  setControl(room: Room, memberId: string): boolean {
    const member = this.findMember(room, memberId);
    if (!member) return false;
    room.controller = member.ws;
    room.controllerId = member.id;
    for (const m of room.members.values()) m.role = m.id === memberId ? "controller" : "viewer";
    return true;
  }

  /** Drop the current controller (e.g. it disconnected). When `canPromote` is
   *  supplied, promotes the first remaining member approved by it; otherwise
   *  promotes only the first remaining controller-capable member (joined via
   *  `addController`), never auto-promoting explicit read-only viewers. */
  removeMember(
    room: Room,
    ws: WebSocket,
    canPromote?: (member: RoomMember) => boolean,
  ): RoomMember | null {
    const key = wsId(ws);
    const member = room.members.get(key);
    if (!member) return null;
    room.members.delete(key);
    if (room.controllerId !== member.id) return member; // plain viewer left
    room.controller = null;
    room.controllerId = null;
    const eligible = canPromote ?? ((candidate: RoomMember) => candidate.promotable === true);
    for (const candidate of room.members.values()) {
      if (eligible(candidate)) {
        room.controller = candidate.ws;
        room.controllerId = candidate.id;
        for (const m of room.members.values()) m.role = m.id === candidate.id ? "controller" : "viewer";
        break;
      }
    }
    return member;
  }

  findMember(room: Room, memberId: string): RoomMember | null {
    for (const m of room.members.values()) if (m.id === memberId) return m;
    return null;
  }

  /** Member record for a socket, or null. */
  memberOf(room: Room, ws: WebSocket): RoomMember | null {
    return room.members.get(wsId(ws)) ?? null;
  }

  /** True when this socket is the active controller of the room. */
  isController(room: Room, ws: WebSocket): boolean {
    const m = room.members.get(wsId(ws));
    return !!m && room.controllerId === m.id && room.controller === ws;
  }

  membersList(room: Room): Array<{ id: string; name: string; role: MemberRole }> {
    return [...room.members.values()].map((m) => ({ id: m.id, name: m.name, role: m.role }));
  }

  attachAgent(room: Room, ws: WebSocket) {
    room.agent = ws;
  }

  // ------------------------------------------------------------- lifecycle

  end(id: string, reason: string) {
    const s = this.rooms.get(id);
    if (!s) return;
    this.rooms.delete(id);
    if (this.byDevice.get(s.deviceId) === id) this.byDevice.delete(s.deviceId);
    this.pendingConfirm.delete(id);
    for (const [reqId, req] of this.pendingConfirm) {
      if (req.roomId === id) this.pendingConfirm.delete(reqId);
    }
    const sockets = new Set<WebSocket>();
    if (s.agent) sockets.add(s.agent);
    for (const m of s.members.values()) sockets.add(m.ws);
    const disconnectCode = classifyDisconnectReason(reason);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ v: 1, type: "room.ended", roomId: id, reason, disconnectCode }));
      }
    }
    s.controller = null;
    s.agent = null;
    s.members.clear();
  }

  /** Remove a controller socket from every room it is attached to. */
  detachController(ws: WebSocket, canPromote?: (room: Room, member: RoomMember) => boolean) {
    for (const s of [...this.rooms.values()]) {
      if (s.members.has(wsId(ws))) {
        this.removeMember(s, ws, canPromote ? (m) => canPromote(s, m) : undefined);
      }
      if (s.members.size === 0 && s.controller === null) {
        // nobody left in this room at all -> tear it down
        this.end(s.id, "controller disconnected");
      }
    }
  }

  /** Remove an agent socket from every room it serves. */
  detachAgent(ws: WebSocket) {
    for (const s of [...this.rooms.values()]) {
      if (s.agent === ws) this.end(s.id, "agent disconnected");
    }
  }

  // --------------------------------------------------------------- invites

  createInvite(roomId: string, code: string, deviceId: string, ownerId: string, requiresConfirmation: boolean, ttlMs = 30 * 60 * 1000): InviteInfo {
    const token = randomToken();
    const inv: InviteInfo = {
      token,
      code,
      deviceId,
      ownerId,
      roomId,
      createdAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
      requiresConfirmation,
      used: false,
    };
    this.invites.set(token, inv);
    return inv;
  }

  getInvite(token: string): InviteInfo | null {
    const inv = this.invites.get(token);
    if (!inv) return null;
    if (inv.expiresAt < Date.now()) {
      this.invites.delete(token);
      return null;
    }
    return inv;
  }

  markInviteUsed(token: string) {
    const inv = this.invites.get(token);
    if (inv) inv.used = true;
  }

  // ----------------------------------------------------- confirmation flow

  /** Register a guest's request for confirmation; returns the guestId to reply with. */
  requestConfirm(roomId: string, guestName: string, code: string): PendingConfirm {
    const guestId = randomToken();
    const req: PendingConfirm = { guestId, roomId, guestName, code, at: Date.now() };
    this.pendingConfirm.set(guestId, req);
    return req;
  }

  getConfirm(guestId: string): PendingConfirm | null {
    return this.pendingConfirm.get(guestId) ?? null;
  }

  resolveConfirm(guestId: string): PendingConfirm | null {
    const req = this.pendingConfirm.get(guestId);
    if (!req) return null;
    this.pendingConfirm.delete(guestId);
    return req;
  }
}

export { RoomRegistry as RoomManager };

// ---------------------------------------------------------------- helpers

function wsId(ws: WebSocket): string {
  // socket-unique key without importing symbols (CSPRNG, V13-11)
  return (ws as unknown as { __id?: string }).__id ?? ((ws as unknown as { __id: string }).__id = randomBytes(6).toString("hex"));
}

function randomId(): string {
  return `r${Date.now().toString(36)}${randomBytes(6).toString("hex")}`;
}

function randomToken(): string {
  return randomBytes(16).toString("hex");
}
