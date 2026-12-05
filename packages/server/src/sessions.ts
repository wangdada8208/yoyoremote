/**
 * Session manager: pairs a controller with an agent device and relays
 * media frames (binary) + input events (JSON) between them.
 */
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { Quality, SessionMeta, InputEvent } from "@yoyoremote/protocol";

export interface Session {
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

export class SessionManager {
  private sessions = new Map<string, Session>();
  /** deviceId -> currently active session id (one session per device) */
  private byDevice = new Map<string, string>();

  create(deviceId: string, deviceName: string, owner: string, quality: Quality = "standard"): Session {
    const existing = this.byDevice.get(deviceId);
    if (existing) this.end(existing, "replaced by new session");
    const s: Session = {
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
    this.sessions.set(s.id, s);
    this.byDevice.set(deviceId, s.id);
    return s;
  }

  get(id: string): Session | null {
    return this.sessions.get(id) ?? null;
  }

  byAgent(agentSocket: WebSocket): Session | null {
    for (const s of this.sessions.values()) {
      if (s.agent === agentSocket) return s;
    }
    return null;
  }

  getByDevice(deviceId: string): Session | null {
    const id = this.byDevice.get(deviceId);
    return id ? this.sessions.get(id) ?? null : null;
  }

  attachController(s: Session, ws: WebSocket) {
    s.controller = ws;
  }

  attachAgent(s: Session, ws: WebSocket) {
    s.agent = ws;
  }

  meta(s: Session, width: number, height: number): SessionMeta {
    return {
      sessionId: s.id,
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      width,
      height,
      quality: s.quality,
    };
  }

  countFrames(s: Session) {
    s.frameCount++;
  }

  countInput(s: Session) {
    s.inputCount++;
  }

  end(id: string, reason: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    if (this.byDevice.get(s.deviceId) === id) this.byDevice.delete(s.deviceId);
    // notify both sides
    for (const ws of [s.controller, s.agent]) {
      if (ws && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ v: 1, type: "session.ended", sessionId: id, reason }));
      }
    }
    s.controller = null;
    s.agent = null;
  }

  /** Remove a controller socket from all sessions it was attached to. */
  detachController(ws: WebSocket) {
    for (const s of [...this.sessions.values()]) {
      if (s.controller === ws) this.end(s.id, "controller disconnected");
    }
  }

  /** Remove an agent socket from all sessions it was attached to. */
  detachAgent(ws: WebSocket) {
    for (const s of [...this.sessions.values()]) {
      if (s.agent === ws) this.end(s.id, "agent disconnected");
    }
  }
}

export type { InputEvent };