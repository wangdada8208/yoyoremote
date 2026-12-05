/**
 * WebSocket hub: agent connections (/ws/agent) and controller connections
 * (/ws/controller), plus session pairing and media/input relay.
 *
 * Control plane: JSON messages (see packages/protocol/src/types.ts).
 * Media plane:   binary frames relayed agent -> server -> controller.
 */
import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import {
  type AgentMessage,
  type ControllerMessage,
  type DeviceInfo,
  ErrorCodes,
  isQuality,
  isInputEvent,
  decodeHeader,
} from "@yoyoremote/protocol";
import type { Store, DeviceRecord } from "./store.ts";
import type { Auth } from "./auth.ts";
import type { SessionManager, Session } from "./sessions.ts";

interface ControllerState {
  username: string;
  sessionId: string | null;
}

type RoleSocket = WebSocket & { __role?: "agent" | "controller"; __device?: DeviceRecord };

export class Hub {
  readonly wss: WebSocketServer;
  /** deviceId -> live agent socket */
  private agents = new Map<string, RoleSocket>();
  /** controller socket -> state */
  private controllers = new Map<RoleSocket, ControllerState>();
  /** input event key `${sessionId}:${seq}` -> send timestamp, for RTT measurement */
  private pendingInput = new Map<string, number>();

  private store: Store;
  private auth: Auth;
  private sessions: SessionManager;

  constructor(
    server: import("node:http").Server,
    store: Store,
    auth: Auth,
    sessions: SessionManager,
  ) {
    this.store = store;
    this.auth = auth;
    this.sessions = sessions;
    this.wss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (req, socket, head) => {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      if (pathname !== "/ws/agent" && pathname !== "/ws/controller") {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        (ws as RoleSocket).__role = pathname === "/ws/agent" ? "agent" : "controller";
        this.wss.emit("connection", ws, req);
      });
    });

    this.wss.on("connection", (ws) => {
      const sock = ws as RoleSocket;
      ws.on("message", (data, isBinary) => {
        try {
          if (isBinary) {
            this.onBinaryFrame(sock, data as Buffer);
            return;
          }
          const msg = JSON.parse(data.toString());
          if (sock.__role === "agent") this.onAgentMessage(sock, msg as AgentMessage);
          else this.onControllerMessage(sock, msg as ControllerMessage);
        } catch (err) {
          console.error("[hub] handler error:", err);
        }
      });
      const bye = () => this.onClose(sock);
      ws.on("close", bye);
      ws.on("error", bye);
    });
  }

  // --- agent side ---------------------------------------------------------

  private onAgentMessage(ws: RoleSocket, msg: AgentMessage) {
    switch (msg.type) {
      case "hello": {
        const account = this.store.verifyAccount(msg.username, msg.password);
        if (!account) {
          this.send(ws, { v: 1, type: "auth.fail", reason: "用户名或密码错误" });
          ws.close(4001, "auth failed");
          return;
        }
        const device = this.store.registerDevice(account.username, msg.deviceName, msg.os);
        // replace any stale socket for the same device
        const stale = this.agents.get(device.id);
        if (stale && stale !== ws) {
          try {
            stale.close(4000, "replaced by new connection");
          } catch {}
        }
        ws.__device = device;
        this.agents.set(device.id, ws);
        this.send(ws, {
          v: 1,
          type: "auth.ok",
          token: device.token,
          deviceId: device.id,
          pairingCode: device.pairingCode,
        });
        this.broadcastDeviceStatus(device);
        console.log(`[hub] agent online: ${device.name} (${device.id.slice(0, 8)}) code=${device.pairingCode}`);
        break;
      }
      case "heartbeat": {
        if (!ws.__device) break;
        this.store.touch(ws.__device.id);
        break;
      }
      case "input.ack": {
        const session = this.sessions.byAgent(ws);
        const ctrl = session?.controller;
        const key = session ? `${session.id}:${msg.seq}` : "";
        const sentAt = this.pendingInput.get(key);
        if (sentAt !== undefined) this.pendingInput.delete(key);
        const rttMs = sentAt !== undefined ? Date.now() - sentAt : -1;
        if (ctrl && ctrl.readyState === ctrl.OPEN) {
          ctrl.send(JSON.stringify({ v: 1, type: "input.ack", sessionId: session?.id ?? "", seq: msg.seq, applied: msg.applied, rttMs }));
        }
        break;
      }
      case "stats": {
        const session = this.sessions.byAgent(ws);
        const ctrl = session?.controller;
        if (ctrl && ctrl.readyState === ctrl.OPEN) {
          ctrl.send(JSON.stringify({ v: 1, type: "stats", fps: msg.fps, inputCount: msg.inputCount }));
        }
        break;
      }
      case "session.ready": {
        const session = this.sessions.get(msg.sessionId);
        if (!session || session.agent !== ws) break;
        const ctrl = session.controller;
        if (ctrl && ctrl.readyState === ctrl.OPEN) {
          this.send(ctrl, {
            v: 1,
            type: "session.started",
            session: this.sessions.meta(session, msg.width, msg.height),
          });
        }
        console.log(`[hub] session ${session.id.slice(0, 8)} ready: ${msg.width}x${msg.height} @${msg.fps}fps`);
        break;
      }
      case "session.ended": {
        // agent reports the session finished on its side
        this.sessions.end(msg.sessionId, msg.reason);
        break;
      }
      default:
        break;
    }
  }

  // --- controller side ------------------------------------------------------

  private onControllerMessage(ws: RoleSocket, msg: ControllerMessage) {
    const state = this.controllers.get(ws);
    switch (msg.type) {
      case "login": {
        const username = this.auth.resolve(msg.token);
        if (!username) {
          this.send(ws, { v: 1, type: "auth.fail", reason: "token 无效或已过期" });
          ws.close(4001, "auth failed");
          return;
        }
        this.controllers.set(ws, { username, sessionId: null });
        this.send(ws, { v: 1, type: "auth.ok", user: { username } });
        this.sendDevices(ws, username);
        break;
      }
      case "devices.list": {
        if (state) this.sendDevices(ws, state.username);
        break;
      }
      case "session.start": {
        if (!state) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
        }
        const device = this.resolveDevice(msg);
        if (!device) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_NOT_FOUND, message: "设备不存在或验证码错误" });
        }
        const agentWs = this.agents.get(device.id);
        if (!agentWs || agentWs.readyState !== agentWs.OPEN) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_OFFLINE, message: "设备不在线" });
        }
        if (state.sessionId) this.sessions.end(state.sessionId, "replaced by new session");
        const quality = msg.quality && isQuality(msg.quality) ? msg.quality : "standard";
        const session = this.sessions.create(device.id, device.name, state.username, quality);
        this.sessions.attachController(session, ws);
        this.sessions.attachAgent(session, agentWs);
        state.sessionId = session.id;
        this.send(agentWs, { v: 1, type: "session.request", sessionId: session.id, quality });
        console.log(`[hub] session ${session.id.slice(0, 8)} -> ${device.name}`);
        break;
      }
      case "session.quality": {
        const session = this.sessions.get(msg.sessionId);
        if (!session || session.controller !== ws || !isQuality(msg.quality)) return;
        session.quality = msg.quality;
        if (session.agent && session.agent.readyState === session.agent.OPEN) {
          this.send(session.agent, { v: 1, type: "quality.set", sessionId: session.id, quality: msg.quality });
        }
        break;
      }
      case "input": {
        const session = this.sessions.get(msg.sessionId);
        if (!session || session.controller !== ws) return;
        if (!session.agent || session.agent.readyState !== session.agent.OPEN) return;
        if (!isInputEvent(msg.event)) return;
        this.sessions.countInput(session);
        const key = `${session.id}:${msg.seq}`;
        this.pendingInput.set(key, Date.now());
        if (this.pendingInput.size > 4096) {
          const oldest = this.pendingInput.keys().next().value;
          if (oldest !== undefined) this.pendingInput.delete(oldest);
        }
        this.send(session.agent, { v: 1, type: "input", sessionId: session.id, seq: msg.seq, event: msg.event });
        break;
      }
      case "session.end": {
        const session = this.sessions.get(msg.sessionId);
        if (session && (session.controller === ws || session.agent === ws)) {
          this.sessions.end(session.id, "ended by controller");
          if (state) state.sessionId = null;
        }
        break;
      }
      default:
        break;
    }
  }

  // --- binary media relay (agent -> controller) -----------------------------

  private onBinaryFrame(ws: RoleSocket, buf: Buffer) {
    if (ws.__role !== "agent" || !ws.__device) return;
    const header = decodeHeader(buf);
    if (!header) return;
    const session = this.sessions.byAgent(ws);
    if (!session) return; // no active session for this agent
    const ctrl = session.controller;
    if (ctrl && ctrl.readyState === ctrl.OPEN) {
      // forward the frame verbatim; the controller decodes the header itself
      ctrl.send(buf, { binary: true });
    }
  }

  // --- helpers ---------------------------------------------------------------

  private resolveDevice(msg: Extract<ControllerMessage, { type: "session.start" }>): DeviceRecord | null {
    if (msg.deviceId) return this.store.getDeviceById(msg.deviceId);
    if (msg.code) {
      for (const [, ws] of this.agents) {
        if (ws.__device && ws.__device.pairingCode === msg.code) return this.store.getDeviceById(ws.__device.id);
      }
    }
    return null;
  }

  private broadcastDeviceStatus(device: DeviceRecord) {
    const info = {
      id: device.id,
      name: device.name,
      os: device.os,
      online: device.online,
      lastSeen: device.lastSeen,
      pairingCode: device.pairingCode,
    };
    for (const [ws, state] of this.controllers) {
      if (state.username === device.ownerId && this.isOPEN(ws)) {
        this.send(ws, { v: 1, type: "device.status", device: info });
      }
    }
  }

  private sendDevices(ws: RoleSocket, username: string) {
    const items = this.store.listDevices(username).map((d) => ({
      id: d.id,
      name: d.name,
      os: d.os,
      online: d.online,
      lastSeen: d.lastSeen,
      pairingCode: d.pairingCode,
    }));
    this.send(ws, { v: 1, type: "devices", items });
  }

  private isOPEN(ws: unknown): ws is WebSocket {
    return !!ws && typeof (ws as WebSocket).readyState === "number" && (ws as WebSocket).readyState === WebSocket.OPEN;
  }

  private send(ws: RoleSocket, obj: unknown) {
    if (this.isOPEN(ws)) ws.send(JSON.stringify(obj));
  }

  private onClose(ws: RoleSocket) {
    const cState = this.controllers.get(ws);
    if (cState) {
      this.controllers.delete(ws);
      if (cState.sessionId) this.sessions.end(cState.sessionId, "controller disconnected");
      this.sessions.detachController(ws);
      return;
    }
    const device = ws.__device;
    if (device) {
      // only delete if this socket is still the registered one
      if (this.agents.get(device.id) === ws) this.agents.delete(device.id);
      this.store.markOffline(device.id);
      const fresh = this.store.getDeviceById(device.id);
      if (fresh) this.broadcastDeviceStatus(fresh);
      this.sessions.detachAgent(ws);
      console.log(`[hub] agent offline: ${device.name}`);
    }
  }

  private sendToController(username: string, obj: unknown) {
    for (const [ws, state] of this.controllers) {
      if (state.username === username && this.isOPEN(ws)) ws.send(JSON.stringify(obj));
    }
  }
}
