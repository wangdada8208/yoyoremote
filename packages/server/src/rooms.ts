/**
 * Session manager: pairs a controller with an agent device and relays
 * media frames (binary) + input events (JSON) between them.
 */
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { Quality, RoomMeta, InputEvent } from "@yoyoremote/protocol";

export interface Room {
  id: string;
  deviceId: string;
  deviceName: string;
  owner: string;
  quality: Quality;
  controller: WebSocket | null;
  agent: WebSocket | null;
  createdAt: number;
  frameCount: number;
  inputCount: number;
}

export class RoomManager {
  private rooms = new Map<string, Room>();
  /** deviceId -> currently active session id (one session per device) */
  private byDevice = new Map<string, string>();

  create(deviceId: string, deviceName: string, owner: string, quality: Quality = "hd"): Room {
    const existing = this.byDevice.get(deviceId);
    if (existing) this.end(existing, "replaced by new session");
    const s: Room = {
      id: randomUUID(),
      deviceId,
      deviceName,
      owner,
      quality,
      controller: null,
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

  attachController(s: Room, ws: WebSocket) {
    s.controller = ws;
  }

  attachAgent(s: Room, ws: WebSocket) {
    s.agent = ws;
  }

  meta(s: Room, width: number, height: number): RoomMeta {
    return {
      roomId: s.id,
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      width,
      height,
      quality: s.quality,
    };
  }

  countFrames(s: Room) {
    s.frameCount++;
  }

  countInput(s: Room) {
    s.inputCount++;
  }

  end(id: string, reason: string) {
    const s = this.rooms.get(id);
    if (!s) return;
    this.rooms.delete(id);
    if (this.byDevice.get(s.deviceId) === id) this.byDevice.delete(s.deviceId);
    // notify both sides
    for (const ws of [s.controller, s.agent]) {
      if (ws && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ v: 1, type: "room.ended", roomId: id, reason }));
      }
    }
    s.controller = null;
    s.agent = null;
  }

  /** Remove a controller socket from all sessions it was attached to. */
  detachController(ws: WebSocket) {
    for (const s of [...this.rooms.values()]) {
      if (s.controller === ws) this.end(s.id, "controller disconnected");
    }
  }

  /** Remove an agent socket from all sessions it was attached to. */
  detachAgent(ws: WebSocket) {
    for (const s of [...this.rooms.values()]) {
      if (s.agent === ws) this.end(s.id, "agent disconnected");
    }
  }
}

export type { InputEvent };