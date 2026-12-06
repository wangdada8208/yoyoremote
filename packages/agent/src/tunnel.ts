/**
 * Built-in TCP Port Forwarding Tunnel Engine (v3 flagship, uuyc-mux equivalent).
 *
 * Uses Node's built-in `node:net` to open sockets on the agent host and mux
 * their bytes over the existing agent WebSocket as binary TUNNEL_DATA frames.
 *
 * Wire format (big-endian), inside a YRP v3 media frame of type 8:
 *   payload = [u32be seq][u8 flags][bytes]
 *   header.width  = transferIdHash(tunnelId)   (u32, FNV-1a)
 *   header.height = 0
 *   flags bit0    = FIN (close)
 *
 * Security: by default only loopback targets are allowed (127.0.0.1,
 * localhost, ::1). Pass `--allow-lan-tunnel` to lift the restriction.
 */

import * as net from "node:net";
import {
  FrameType,
  TUNNEL_FLAG_FIN,
  tunnelIdHash,
  encodeTunnelChunkPayload,
  encodeMediaFrame,
} from "@yoyoremote/protocol";

export const FRAME_TYPE_TUNNEL_DATA = FrameType.TUNNEL_DATA;
export { TUNNEL_FLAG_FIN };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** Stable 32-bit transfer-id hash for a tunnel (re-exports protocol tunnelIdHash). */
export const tunnelTransferIdHash = tunnelIdHash;

export interface TunnelOpenRequest {
  roomId: string;
  tunnelId: string;
  targetHost: string;
  targetPort: number;
}

export interface TunnelEngineDeps {
  /** send a binary frame over the agent WS (already YRP-framed) */
  sendBinary: (buf: Buffer) => void;
  /** report tunnel.opened on control plane */
  sendOpened?: (roomId: string, tunnelId: string, targetHost: string, targetPort: number) => void;
  /** report tunnel.close on control plane */
  sendClosed?: (roomId: string, tunnelId: string, reason?: string) => void;
  /** report a control-plane error to the controller */
  sendError: (roomId: string, tunnelId: string, code: string, message: string) => void;
  /** log hook */
  log?: (msg: string) => void;
}

interface TunnelSession {
  roomId: string;
  tunnelId: string;
  targetHost: string;
  targetPort: number;
  socket: net.Socket | null;
  closed: boolean;
  seq: number;
}

export class TunnelEngine {
  private sessions = new Map<string, TunnelSession>();
  private current: TunnelSession | null = null;
  private allowLan: boolean;
  private deps: TunnelEngineDeps;
  private log: ((msg: string) => void) | undefined;

  constructor(deps: TunnelEngineDeps, allowLan = false) {
    this.deps = deps;
    this.allowLan = allowLan;
    this.log = deps.log;
  }

  /** Handle `tunnel.open` from the controller. */
  open(req: TunnelOpenRequest): void {
    const { roomId, tunnelId, targetHost, targetPort } = req;
    if (!tunnelId) {
      this.deps.sendError(roomId, tunnelId, "BAD_REQUEST", "missing tunnelId");
      return;
    }
    if (!LOOPBACK_HOSTS.has(targetHost) && !this.allowLan) {
      this.deps.sendError(
        roomId,
        tunnelId,
        "PERMISSION_DENIED",
        `target host ${targetHost} is not loopback; pass --allow-lan-tunnel to permit LAN targets`,
      );
      return;
    }
    if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
      this.deps.sendError(roomId, tunnelId, "BAD_REQUEST", `invalid targetPort ${targetPort}`);
      return;
    }

    const session: TunnelSession = {
      roomId,
      tunnelId,
      targetHost,
      targetPort,
      socket: null,
      closed: false,
      seq: 0,
    };

    const sock = net.connect(targetPort, targetHost, () => {
      session.socket = sock;
      this.deps.sendOpened?.(roomId, tunnelId, targetHost, targetPort);
    });

    sock.on("data", (chunk: Buffer) => {
      if (session.closed) return;
      this.deps.sendBinary(this.frame(session, 0, "data", chunk));
    });

    sock.on("error", (err) => {
      this.deps.sendError(roomId, tunnelId, "CONNECT_FAILED", err.message);
      this.close(tunnelId);
    });

    sock.on("close", () => {
      if (!session.closed) {
        session.closed = true;
        this.deps.sendBinary(this.frame(session, TUNNEL_FLAG_FIN, "closed", Buffer.alloc(0)));
        this.deps.sendClosed?.(roomId, tunnelId, "remote closed");
        this.sessions.delete(tunnelId);
      }
    });

    this.sessions.set(tunnelId, session);
    this.current = session;
  }

  /** Handle inbound binary TUNNEL_DATA from the controller. */
  handleData(body: Buffer, tunnelId?: string): void {
    const session = tunnelId ? this.sessions.get(tunnelId) : this.current;
    if (!session || session.closed) return;
    if (session.socket && !session.socket.destroyed) {
      session.socket.write(body);
    }
  }

  /** Handle `tunnel.close` (or a FIN from the controller). */
  close(tunnelId: string): void {
    const session = this.sessions.get(tunnelId);
    if (!session) return;
    session.closed = true;
    this.sessions.delete(tunnelId);
    if (this.current === session) this.current = null;
    if (session.socket) {
      try {
        session.socket.end();
        session.socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  /** Close every session (end of room session). */
  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.close(id);
  }

  private frame(session: TunnelSession, flags: number, kind: string, body: Buffer): Buffer {
    const seq = session.seq++;
    const payload = encodeTunnelChunkPayload({ seq: seq >>> 0, flags: flags & 0xff, data: body });
    this.log?.(`tunnel ${kind} ${session.tunnelId} seq=${seq} bytes=${body.length}`);
    return encodeMediaFrame({
      roomId: session.roomId,
      type: FrameType.TUNNEL_DATA,
      payload,
      width: tunnelIdHash(session.tunnelId),
      height: 0,
      seq,
    });
  }
}
