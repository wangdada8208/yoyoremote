/**
 * WebSocket hub: agent connections (/ws/agent) and controller connections
 * (/ws/controller), room pairing, multi-viewer membership, guest assistance,
 * flat-by-roomId v2 signaling relay, and zero-knowledge binary media fan-out
 * with per-socket backpressure drop policy.
 *
 * Control plane: JSON messages (see packages/protocol/src/types.ts).
 * Media plane:   binary frames relayed agent -> server -> every controller
 *                (and FILE_CHUNK uploads controller -> server -> agent).
 *
 * Drop policy under backpressure (ws.bufferedAmount > threshold):
 *   - video frames that are NOT keyframes are dropped
 *   - KEYFRAME / FILE_CHUNK / AUDIO_OPUS / E2EE_WRAPPED are never dropped
 */
import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import {
  decodeHeader,
  FrameType,
  FrameFlags,
  type AgentMessage,
  type ControllerMessage,
  ErrorCodes,
  isQuality,
  isInputEvent,
  isRoomCommand,
  isAgentV2Message,
  isControllerV2Message,
  isV6Message,
  V6_CONTROLLER_ONLY,
  isV7MessageType,
  type AgentHealthMsg,
  type AgentUpdateStatusMsg,
} from "@yoyoremote/protocol";
import type { Store, DeviceRecord } from "./store.ts";
import type { Auth } from "./auth.ts";
import { RoomRegistry, type Room } from "./rooms.ts";
import { SessionPolicyEngine } from "./session-policy.ts";
import { DeviceShareManager, type SharePermissions } from "./device-share.ts";
import type { RelayPool } from "./relay-selector.ts";

interface ControllerState {
  username: string;
  socketId: string;
  roomId: string | null;
  memberId: string | null;
  memberName: string;
}

type RoleSocket = WebSocket & {
  __role?: "agent" | "controller";
  __device?: DeviceRecord;
  __socketId?: string;
};

const BACKPRESSURE_BYTES = 2 * 1024 * 1024; // 2 MiB bufferedAmount threshold
const STATS_INTERVAL_MS = 1000;

/** v2+v3 controller -> agent messages that mutate host state (controller-only). */
const CONTROLLER_ONLY_V2 = new Set<string>([
  "display.select",
  "clipboard.sync",
  "clipboard.image",
  "file.list.req",
  "file.offer",
  "file.accept",
  "file.complete",
  "file.cancel",
  "file.error",
  "file.pause",
  "file.resume",
  "record.control",
  "pty.open",
  "pty.data",
  "pty.resize",
  "pty.close",
  "pty.detach",
  "pty.attach",
  "pty.list",
  "gamepad.state",
  "input.shortcut",
  "codec.select",
  "tunnel.open",
  "tunnel.close",
  "audio.config",
  "keymap.sync",
  ...V6_CONTROLLER_ONLY,
  // v7 controller-only mutating messages
  "input.stylus",
  "clipboard.files",
  "clipboard.history.pin",
  "quality.custom",
  "relay.switch",
  "share.grant",
  "share.revoke",
  "agent.update.apply",
]);

export interface RelayStats {
  bytesPerSec: number;
  framesPerSec: number;
  totalBytes: number;
  totalFrames: number;
  droppedFrames: number;
}

export class RelayHub {
  readonly wss: WebSocketServer;
  readonly policy = new SessionPolicyEngine();
  readonly shares = new DeviceShareManager();
  /** deviceId -> live agent socket */
  private agents = new Map<string, RoleSocket>();
  /** controller socket -> state */
  private controllers = new Map<RoleSocket, ControllerState>();
  /** input key `${roomId}:${seq}` -> send timestamp, for RTT */
  private pendingInput = new Map<string, number>();
  /** guestId -> parked guest socket awaiting room.confirm.reply */
  private pendingGuestSockets = new Map<string, { ws: RoleSocket; name: string; code: string }>();
  /** active v3 tunnels: `${roomId}:${tunnelId}` -> metadata */
  private activeTunnels = new Map<string, { roomId: string; tunnelId: string; openedAt: number }>();
  /** v7 latest agent health telemetry per deviceId */
  private agentHealth = new Map<string, AgentHealthMsg>();
  /** v7 latest agent remote update status per deviceId */
  private agentUpdateStatus = new Map<string, AgentUpdateStatusMsg>();
  /** v7 active pinned relay node per roomId */
  private roomRelayNode = new Map<string, string>();
  /** relay byte counters for tunnel frames */
  private tunnelBytes = 0;
  private tunnelFrames = 0;

  private store: Store;
  private auth: Auth;
  private rooms: RoomRegistry;
  private relayPool?: RelayPool;

  private stats = { bytes: 0, frames: 0, lastBytesPerSec: 0, lastFramesPerSec: 0, totalBytes: 0, totalFrames: 0, dropped: 0 };

  constructor(server: Server, store: Store, auth: Auth, rooms: RoomRegistry, relayPool?: RelayPool) {
    this.store = store;
    this.auth = auth;
    this.rooms = rooms;
    this.relayPool = relayPool;
    this.wss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (req, socket, head) => {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      if (pathname !== "/ws/agent" && pathname !== "/ws/controller") {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        (ws as RoleSocket).__role = pathname === "/ws/agent" ? "agent" : "controller";
        (ws as RoleSocket).__socketId = Math.random().toString(36).slice(2, 10);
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

    const statsTimer = setInterval(() => this.flushStats(), STATS_INTERVAL_MS);
    statsTimer.unref?.();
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
        const device = this.store.registerDevice(account.username, msg.deviceName, msg.os, {
          mac: typeof msg.mac === "string" ? msg.mac : undefined,
        });
        const stale = this.agents.get(device.id);
        if (stale && stale !== ws) {
          try {
            stale.close(4000, "replaced by new connection");
          } catch {}
        }
        ws.__device = device;
        this.agents.set(device.id, ws);
        this.store.audit("agent.online", account.username, { deviceId: device.id, detail: device.name });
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
        if (ws.__device) this.store.touch(ws.__device.id);
        break;
      }
      case "input.ack": {
        const room = this.rooms.byAgent(ws);
        if (!room) break;
        const key = `${room.id}:${msg.seq}`;
        const sentAt = this.pendingInput.get(key);
        if (sentAt !== undefined) this.pendingInput.delete(key);
        const rttMs = sentAt !== undefined ? Date.now() - sentAt : -1;
        const ctrl = room.controller;
        if (ctrl && ctrl.readyState === ctrl.OPEN) {
          ctrl.send(JSON.stringify({ v: 1, type: "input.ack", roomId: room.id, seq: msg.seq, applied: msg.applied, rttMs }));
        }
        break;
      }
      case "stats": {
        const room = this.rooms.byAgent(ws);
        if (!room) break;
        this.sendToMembers(room, { v: 1, type: "stats", fps: msg.fps, inputCount: msg.inputCount });
        break;
      }
      case "room.ready": {
        const room = this.rooms.get(msg.roomId);
        if (!room || room.agent !== ws) break;
        this.sendToMembers(room, {
          v: 1,
          type: "room.joined",
          room: this.rooms.meta(room, msg.width, msg.height),
        });
        this.broadcastMembers(room);
        console.log(`[hub] room ${room.id.slice(0, 8)} ready: ${msg.width}x${msg.height} @${msg.fps}fps`);
        break;
      }
      case "room.ended": {
        this.rooms.end(msg.roomId, msg.reason);
        break;
      }
      case "room.command.ack": {
        const room = this.rooms.byAgent(ws);
        if (!room) break;
        this.sendToMembers(room, { v: 1, type: "room.command.ack", roomId: room.id, command: msg.command, applied: msg.applied });
        break;
      }
      default: {
        if (isAgentV2Message(msg) || isV6Message(msg) || isV7MessageType((msg as { type?: unknown }).type)) {
          this.onAgentV2Message(ws, msg as unknown as Record<string, unknown>);
        }
        break;
      }
    }
  }

  // --- controller side ----------------------------------------------------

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
        this.controllers.set(ws, { username, socketId: ws.__socketId ?? "", roomId: null, memberId: null, memberName: username });
        this.store.audit("controller.login", username);
        this.send(ws, { v: 1, type: "auth.ok", user: { username } });
        this.sendDevices(ws, username);
        break;
      }
      case "devices.list": {
        if (state) this.sendDevices(ws, state.username);
        break;
      }
      case "room.join": {
        if (!state) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
        }
        const device = this.resolveDevice(state.username, msg);
        if (!device) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_NOT_FOUND, message: "设备不存在或验证码错误" });
        }
        const agentWs = this.agents.get(device.id);
        if (!agentWs || agentWs.readyState !== agentWs.OPEN) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_OFFLINE, message: "设备不在线" });
        }

        // v6 UU session policy gate: remote toggle, busy conflict, takeover & multi-viewer.
        const existingRoom = this.rooms.getByDevice(device.id);
        const hasLiveExisting = Boolean(
          existingRoom &&
          existingRoom.controller &&
          existingRoom.controller.readyState === existingRoom.controller.OPEN &&
          existingRoom.controller !== ws,
        );
        const wantsTakeover = Boolean((msg as unknown as Record<string, unknown>).takeover);
        const decision = this.policy.canJoinDevice(device.id, {
          hasActiveRoom: hasLiveExisting,
          takeover: wantsTakeover,
          joinExisting: Boolean(msg.joinExisting),
        });
        if (!decision.allowed) {
          return this.send(ws, {
            v: 1,
            type: "error",
            code: decision.code ?? ErrorCodes.PERMISSION_DENIED,
            message: decision.message ?? "当前设备无法建立远控会话",
          });
        }

        // Multi-viewer join: if joinExisting is requested and room exists, attach as viewer.
        if (msg.joinExisting && existingRoom) {
          const member = this.rooms.addViewer(existingRoom, ws, state.memberName);
          state.roomId = existingRoom.id;
          state.memberId = member.id;
          this.send(ws, { v: 1, type: "room.joined", room: this.rooms.meta(existingRoom, 0, 0) });
          this.broadcastMembers(existingRoom);
          return;
        }

        if (hasLiveExisting && existingRoom && wantsTakeover) {
          this.store.audit("room.takeover", state.username, { deviceId: device.id, detail: `prevRoom=${existingRoom.id}` });
          this.rooms.end(existingRoom.id, "taken over by another controller");
        }

        if (state.roomId) this.rooms.end(state.roomId, "replaced by new room");
        const quality = msg.quality && isQuality(msg.quality) ? msg.quality : "hd";
        const room = this.rooms.create(device.id, device.name, state.username, quality);
        const member = this.rooms.addController(room, ws, state.memberName);
        this.rooms.attachAgent(room, agentWs);
        state.roomId = room.id;
        state.memberId = member.id;
        this.store.audit("room.start", state.username, { deviceId: device.id, detail: `room=${room.id} quality=${quality}` });
        this.send(agentWs, { v: 1, type: "room.request", roomId: room.id, quality });
        console.log(`[hub] room ${room.id.slice(0, 8)} -> ${device.name}`);
        break;
      }
      case "room.quality": {
        const room = this.rooms.get(msg.roomId);
        if (!room || room.controller !== ws || !isQuality(msg.quality)) return;
        room.quality = msg.quality;
        if (room.agent && room.agent.readyState === room.agent.OPEN) {
          this.send(room.agent, { v: 1, type: "room.quality.set", roomId: room.id, quality: msg.quality });
        }
        break;
      }
      case "room.command": {
        const room = this.rooms.get(msg.roomId);
        if (!room || room.controller !== ws || !isRoomCommand(msg.command)) return;
        if (state && msg.command.kind === "power" && !this.hasShareActionPermission(room.deviceId, state.username, "canPowerControl")) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "共享权限不允许电源控制" });
        }
        if (room.agent && room.agent.readyState === room.agent.OPEN) {
          this.send(room.agent, { v: 1, type: "room.command.set", roomId: room.id, command: msg.command });
        }
        break;
      }
      case "input": {
        const room = this.rooms.get(msg.roomId);
        if (!room || room.controller !== ws) return;
        if (state && !this.hasShareActionPermission(room.deviceId, state.username, "canInput")) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "共享权限不允许远程输入" });
        }
        if (!room.agent || room.agent.readyState !== room.agent.OPEN) return;
        if (!isInputEvent(msg.event)) return;
        room.inputCount++;
        const key = `${room.id}:${msg.seq}`;
        this.pendingInput.set(key, Date.now());
        if (this.pendingInput.size > 4096) {
          const oldest = this.pendingInput.keys().next().value;
          if (oldest !== undefined) this.pendingInput.delete(oldest);
        }
        this.send(room.agent, { v: 1, type: "input", roomId: room.id, seq: msg.seq, event: msg.event });
        break;
      }
      case "room.end": {
        const room = this.rooms.get(msg.roomId);
        if (room && (room.controller === ws || room.agent === ws)) {
          this.maybeLockOnDisconnect(room, state?.username ?? "-");
          this.store.audit("room.end", state?.username ?? "-", { deviceId: room.deviceId, detail: `room=${room.id}` });
          this.rooms.end(room.id, "ended by controller");
          if (state) {
            state.roomId = null;
            state.memberId = null;
          }
        }
        break;
      }
      default: {
        if (isControllerV2Message(msg) || isV6Message(msg) || isV7MessageType((msg as { type?: unknown }).type)) {
          this.onV2Message(ws, msg as unknown as Record<string, unknown>);
        }
        break;
      }
    }
  }

  // --- v2 relay: flat control messages routed by roomId -------------------

  private onV2Message(ws: RoleSocket, msg: Record<string, unknown>) {
    const type = String(msg.type ?? "");
    const state = this.controllers.get(ws);
    const roomId = typeof msg.roomId === "string" && msg.roomId ? msg.roomId : state?.roomId ?? "";
    const room = roomId ? this.rooms.get(roomId) : null;

    switch (type) {
      case "guest.create": {
        if (!state) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
        }
        const deviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : room?.deviceId;
        if (!deviceId) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_NOT_FOUND, message: "缺少目标设备" });
        }
        const inv = this.store.createGuestInvite(deviceId, state.username, {
          requiresConfirmation: Boolean(msg.confirmRequired),
        });
        this.store.audit("guest.create", state.username, { deviceId, detail: `code=${inv.code} confirm=${inv.requiresConfirmation}` });
        this.send(ws, {
          v: 1,
          type: "guest.created",
          guestId: inv.token,
          code: inv.code,
          token: inv.token,
          expiresAt: inv.expiresAt,
          confirmRequired: inv.requiresConfirmation,
        });
        return;
      }

      case "guest.join": {
        const key = String(msg.token ?? msg.code ?? "");
        const inv = this.store.getGuestInvite(key);
        if (!inv) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_NOT_FOUND, message: "邀请码无效或已过期" });
        }
        const agentWs = this.agents.get(inv.deviceId);
        if (!agentWs || agentWs.readyState !== agentWs.OPEN) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_OFFLINE, message: "设备不在线" });
        }
        let targetRoom = this.rooms.getByDevice(inv.deviceId);
        const guestName = String(msg.name ?? state?.username ?? "guest");
        if (!targetRoom) {
          const dev = this.store.getDeviceById(inv.deviceId);
          targetRoom = this.rooms.create(inv.deviceId, dev?.name ?? "remote", inv.ownerId, "hd");
          this.rooms.attachAgent(targetRoom, agentWs);
          this.send(agentWs, { v: 1, type: "room.request", roomId: targetRoom.id, quality: "hd" });
        }
        if (inv.requiresConfirmation) {
          const req = this.rooms.requestConfirm(targetRoom.id, guestName, inv.code);
          this.pendingGuestSockets.set(req.guestId, { ws, name: guestName, code: inv.code });
          const confirmMsg = {
            v: 1,
            type: "room.confirm.request",
            roomId: targetRoom.id,
            guestId: req.guestId,
            from: guestName,
            code: inv.code,
            guestName,
            fromName: guestName,
          };
          if (targetRoom.agent && this.isOpen(targetRoom.agent)) this.send(targetRoom.agent, confirmMsg);
          this.sendToMembers(targetRoom, confirmMsg);
          return;
        }
        this.store.markGuestInviteUsed(inv.token);
        this.attachGuest(targetRoom, ws, guestName);
        return;
      }

      case "room.confirm.reply": {
        this.handleConfirmReply(String(msg.guestId ?? ""), Boolean(msg.approved), typeof msg.reason === "string" ? msg.reason : undefined);
        return;
      }

      case "room.control_mode": {
        if (!room) return;
        const member = this.rooms.memberOf(room, ws);
        if (!member) return;
        const mode = msg.mode === "view" ? "view" : "control";
        if (mode === "control") {
          const targetId = typeof msg.controllerId === "string" && msg.controllerId ? msg.controllerId : member.id;
          // Current active controller can transfer to anyone; or anyone can claim if nobody holds control.
          if (room.controller === ws || room.controller === null) {
            this.rooms.setControl(room, targetId);
          } else {
            return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "无权切换控制权" });
          }
        } else if (room.controller === ws) {
          // Current controller steps down to viewer.
          member.role = "viewer";
          room.controller = null;
          room.controllerId = null;
        }
        this.broadcastMembers(room);
        this.sendToMembers(room, {
          v: 1,
          type: "room.control_mode",
          roomId: room.id,
          controllerId: room.controllerId,
          mode: room.controllerId ? "control" : "view",
        });
        return;
      }

      case "host.unlock": {
        if (!room) return;
        const devPolicy = this.policy.getPolicy(room.deviceId);
        const credential = typeof msg.credential === "string" ? msg.credential : "";
        const verifyOnly = Boolean(msg.verifyOnly);
        if (devPolicy.requireUnlockPin) {
          const verdict = this.policy.verifyUnlockCredential(room.deviceId, credential);
          this.store.audit("host.unlock", state?.username ?? "-", {
            deviceId: room.deviceId,
            detail: `ok=${verdict.ok} verifyOnly=${verifyOnly}`,
          });
          this.send(ws, {
            v: 1,
            type: "host.unlock.ack",
            roomId: room.id,
            ok: verdict.ok,
            unlocked: verdict.ok && !verifyOnly,
            message: verdict.message,
          });
          if (verdict.ok && !verifyOnly && room.agent && this.isOpen(room.agent)) {
            this.send(room.agent, { v: 1, type: "host.unlock", roomId: room.id, credential: "", verifyOnly: false });
          }
          return;
        }
        if (room.agent && this.isOpen(room.agent)) {
          this.send(room.agent, { ...msg, v: 1, roomId: room.id });
        }
        return;
      }

      case "power.cancel": {
        if (!room) return;
        if (!this.rooms.isController(room, ws)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权执行此操作" });
        }
        const cancelResult = this.policy.cancelPower(room.deviceId);
        this.store.audit("power.cancel", state?.username ?? "-", { deviceId: room.deviceId, detail: cancelResult.message });
        if (room.agent && this.isOpen(room.agent)) {
          this.send(room.agent, { v: 1, type: "power.cancel", roomId: room.id });
        }
        this.sendToMembers(room, {
          v: 1,
          type: "room.command.ack",
          roomId: room.id,
          command: "power.cancel",
          applied: cancelResult.cancelled,
          message: cancelResult.message,
        });
        return;
      }

      case "annotate.stroke":
      case "annotate.clear":
      case "annotate.mode": {
        if (!room) return;
        if (state && !this.hasShareActionPermission(room.deviceId, state.username, "canAnnotate")) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "共享权限不允许屏幕批注" });
        }
        if (CONTROLLER_ONLY_V2.has(type) && !this.rooms.isController(room, ws)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权执行此操作" });
        }
        const payload = { ...msg, v: 1, roomId: room.id };
        if (room.agent && this.isOpen(room.agent)) {
          this.send(room.agent, payload);
        }
        // Multi-viewer whiteboard fan-out to peer controllers (excluding sender)
        for (const m of room.members.values()) {
          if (m.ws !== ws && this.isOpen(m.ws as RoleSocket)) {
            this.send(m.ws as RoleSocket, payload);
          }
        }
        return;
      }

      case "chat.message":
      case "chat.ack":
      case "chat.typing":
      case "clipboard.history.sync": {
        if (!room) return;
        const payload = { ...msg, v: 1, roomId: room.id };
        if (room.agent && this.isOpen(room.agent)) {
          this.send(room.agent, payload);
        }
        for (const m of room.members.values()) {
          if (m.ws !== ws && this.isOpen(m.ws as RoleSocket)) {
            this.send(m.ws as RoleSocket, payload);
          }
        }
        return;
      }

      case "relay.nodes": {
        if (!room) return;
        const nodes = this.listRelayNodes(room.id);
        this.send(ws, {
          v: 1,
          type: "relay.nodes",
          roomId: room.id,
          currentNodeId: this.roomRelayNode.get(room.id) ?? nodes[0]?.id ?? "self-hosted-primary",
          nodes,
        });
        return;
      }

      case "relay.switch": {
        if (!room) return;
        if (!this.rooms.isController(room, ws)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权切换中转节点" });
        }
        const targetNodeId = typeof msg.targetNodeId === "string" ? msg.targetNodeId : "";
        const previousNodeId = this.roomRelayNode.get(room.id) ?? "self-hosted-primary";
        const selected = this.relayPool ? this.relayPool.select({ preferredId: targetNodeId }) : null;
        const ok = Boolean(targetNodeId) && (!this.relayPool || selected?.id === targetNodeId || this.relayPool.listNodes().some((n) => n.id === targetNodeId));
        const activeNodeId = ok ? targetNodeId : previousNodeId;
        if (ok) {
          this.roomRelayNode.set(room.id, activeNodeId);
          this.store.audit("relay.switch", state?.username ?? "-", { deviceId: room.deviceId, detail: `${previousNodeId}->${activeNodeId}` });
        }
        const ack = {
          v: 1,
          type: "relay.switch.ack",
          roomId: room.id,
          ok,
          activeNodeId,
          previousNodeId,
          estimatedRttMs: selected?.rttMs ?? 0,
          message: ok ? `已切换至中转节点 ${activeNodeId}` : `目标节点 ${targetNodeId} 不可用`,
        };
        this.sendToMembers(room, ack);
        if (room.agent && this.isOpen(room.agent)) this.send(room.agent, ack);
        return;
      }

      case "agent.update.apply":
      case "agent.update.check": {
        if (!state) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
        }
        const targetDeviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : room?.deviceId ?? "";
        const dev = targetDeviceId ? this.store.getDeviceById(targetDeviceId) : null;
        if (!dev || dev.ownerId !== state.username) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "仅设备所有者可触发远程更新" });
        }
        const agentWs = this.agents.get(dev.id);
        if (!agentWs || !this.isOpen(agentWs)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_OFFLINE, message: "设备不在线" });
        }
        this.store.audit(type, state.username, { deviceId: dev.id, detail: String(msg.targetVersion ?? "") });
        this.send(agentWs, { ...msg, v: 1, deviceId: dev.id });
        return;
      }

      default: {
        if (!room || !room.agent || !this.isOpen(room.agent)) return;
        if (CONTROLLER_ONLY_V2.has(type) && !this.rooms.isController(room, ws)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权执行此操作" });
        }
        if (state) {
          const permKey = this.requiredSharePermissionFor(type);
          if (permKey && !this.hasShareActionPermission(room.deviceId, state.username, permKey)) {
            return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "共享权限不足" });
          }
        }
        const tunnelId = typeof msg.tunnelId === "string" ? msg.tunnelId : "";
        if (type === "tunnel.open" && tunnelId) {
          this.activeTunnels.set(`${room.id}:${tunnelId}`, { roomId: room.id, tunnelId, openedAt: Date.now() });
        } else if (type === "tunnel.close" && tunnelId) {
          this.activeTunnels.delete(`${room.id}:${tunnelId}`);
        }
        // Flat relay controller -> agent (ensure roomId & v:1 are stamped).
        this.send(room.agent, { ...msg, v: 1, roomId: room.id });
        return;
      }
    }
  }

  private onAgentV2Message(ws: RoleSocket, msg: Record<string, unknown>) {
    const type = String(msg.type ?? "");
    if (type === "room.confirm.reply") {
      this.handleConfirmReply(String(msg.guestId ?? ""), Boolean(msg.approved), typeof msg.reason === "string" ? msg.reason : undefined);
      return;
    }
    // v7 device-scoped telemetry & update status (works even when no room is active)
    const deviceId = ws.__device?.id ?? (typeof msg.deviceId === "string" ? msg.deviceId : "");
    if (type === "agent.health" && deviceId) {
      const snap = { ...msg, v: 1, deviceId } as unknown as AgentHealthMsg;
      this.agentHealth.set(deviceId, snap);
      const room = (typeof msg.roomId === "string" ? this.rooms.get(msg.roomId) : null) ?? this.rooms.byAgent(ws);
      if (room) this.sendToMembers(room, { ...snap, roomId: room.id });
      return;
    }
    if (type === "agent.update.status" && deviceId) {
      const st = { ...msg, v: 1, deviceId } as unknown as AgentUpdateStatusMsg;
      this.agentUpdateStatus.set(deviceId, st);
      const room = this.rooms.byAgent(ws);
      if (room) this.sendToMembers(room, st);
      const dev = this.store.getDeviceById(deviceId);
      if (dev) {
        for (const [cws, cstate] of this.controllers) {
          if (cstate.username === dev.ownerId && this.isOpen(cws)) this.send(cws, st);
        }
      }
      return;
    }
    const room = (typeof msg.roomId === "string" ? this.rooms.get(msg.roomId) : null) ?? this.rooms.byAgent(ws);
    if (!room) return;
    const tunnelId = typeof msg.tunnelId === "string" ? msg.tunnelId : "";
    if ((type === "tunnel.close" || type === "tunnel.error") && tunnelId) {
      this.activeTunnels.delete(`${room.id}:${tunnelId}`);
    }
    this.sendToMembers(room, { ...msg, v: 1, roomId: room.id });
  }

  private handleConfirmReply(guestId: string, approved: boolean, reason?: string) {
    const req = this.rooms.resolveConfirm(guestId);
    if (!req) return;
    const room = this.rooms.get(req.roomId);
    const parked = this.pendingGuestSockets.get(guestId);
    this.pendingGuestSockets.delete(guestId);

    if (room && room.agent && this.isOpen(room.agent)) {
      this.send(room.agent, { v: 1, type: "room.confirm.reply", roomId: room.id, guestId, approved, reason });
    }
    if (!parked) return;
    if (approved && room) {
      this.store.markGuestInviteUsed(req.code);
      this.attachGuest(room, parked.ws, parked.name);
    } else {
      this.send(parked.ws, {
        v: 1,
        type: "error",
        code: ErrorCodes.PERMISSION_DENIED,
        message: reason || "远端拒绝了协助请求",
      });
    }
  }

  private attachGuest(room: Room, ws: RoleSocket, guestName: string) {
    let state = this.controllers.get(ws);
    if (!state) {
      state = { username: guestName, socketId: ws.__socketId ?? "", roomId: null, memberId: null, memberName: guestName };
      this.controllers.set(ws, state);
    }
    const member = room.controller === null ? this.rooms.addController(room, ws, guestName) : this.rooms.addViewer(room, ws, guestName);
    state.roomId = room.id;
    state.memberId = member.id;
    state.memberName = guestName;
    this.send(ws, { v: 1, type: "room.joined", room: this.rooms.meta(room, 0, 0) });
    this.broadcastMembers(room);
  }

  // --- binary media relay -------------------------------------------------

  private onBinaryFrame(ws: RoleSocket, buf: Buffer) {
    const header = decodeHeader(buf);
    if (!header) return;

    // Controller -> Agent binary frames: FILE_CHUNK uploads and v3 TUNNEL_DATA.
    if (ws.__role === "controller") {
      if (header.type !== FrameType.FILE_CHUNK && header.type !== FrameType.TUNNEL_DATA) return;
      const state = this.controllers.get(ws);
      const room = state?.roomId ? this.rooms.get(state.roomId) : null;
      if (!room || !room.agent || !this.isOpen(room.agent)) return;
      if (!this.rooms.isController(room, ws)) return;
      room.agent.send(buf, { binary: true });
      this.stats.bytes += buf.length;
      this.stats.frames++;
      if (header.type === FrameType.TUNNEL_DATA) {
        this.tunnelBytes += buf.length;
        this.tunnelFrames++;
      }
      return;
    }

    // Agent -> Controllers binary fan-out.
    if (ws.__role !== "agent" || !ws.__device) return;
    const room = this.rooms.byAgent(ws);
    if (!room) return;

    const isKeyframe = (header.flags & FrameFlags.KEYFRAME) !== 0;
    const isTunnel = header.type === FrameType.TUNNEL_DATA;
    const neverDrop =
      isKeyframe ||
      isTunnel ||
      header.type === FrameType.FILE_CHUNK ||
      header.type === FrameType.AUDIO_OPUS ||
      header.type === FrameType.E2EE_WRAPPED;
    let delivered = 0;

    for (const m of room.members.values()) {
      const sock = m.ws as RoleSocket;
      if (sock.readyState !== sock.OPEN) continue;
      if (sock.bufferedAmount > BACKPRESSURE_BYTES && !neverDrop) {
        this.stats.dropped++;
        continue;
      }
      sock.send(buf, { binary: true });
      delivered++;
    }

    this.stats.bytes += buf.length;
    this.stats.frames++;
    if (isTunnel) {
      this.tunnelBytes += buf.length;
      this.tunnelFrames++;
    }
    room.frameCount++;
    if (delivered === 0) this.stats.dropped++;
  }

  // --- observability ------------------------------------------------------

  getStats(): RelayStats {
    return {
      bytesPerSec: this.stats.lastBytesPerSec || this.stats.bytes,
      framesPerSec: this.stats.lastFramesPerSec || this.stats.frames,
      totalBytes: this.stats.totalBytes + this.stats.bytes,
      totalFrames: this.stats.totalFrames + this.stats.frames,
      droppedFrames: this.stats.dropped,
    };
  }

  getMetrics() {
    return {
      onlineAgents: this.agents.size,
      connectedControllers: this.controllers.size,
      activeRooms: this.rooms.countRooms(),
      registeredDevices: this.store.countDevices(),
      activeTunnels: this.activeTunnels.size,
      tunnelBytes: this.tunnelBytes,
      tunnelFrames: this.tunnelFrames,
      relay: this.getStats(),
    };
  }

  private flushStats() {
    this.stats.lastBytesPerSec = this.stats.bytes;
    this.stats.lastFramesPerSec = this.stats.frames;
    this.stats.totalBytes += this.stats.bytes;
    this.stats.totalFrames += this.stats.frames;
    this.stats.bytes = 0;
    this.stats.frames = 0;
  }

  getAgentHealth(deviceId: string): AgentHealthMsg | null {
    return this.agentHealth.get(deviceId) ?? null;
  }

  getAgentUpdateStatus(deviceId: string): AgentUpdateStatusMsg | null {
    return this.agentUpdateStatus.get(deviceId) ?? null;
  }

  sendAgentUpdate(deviceId: string, msg: Record<string, unknown>): boolean {
    const agentWs = this.agents.get(deviceId);
    if (!agentWs || !this.isOpen(agentWs)) return false;
    this.send(agentWs, { ...msg, v: 1, deviceId });
    return true;
  }

  listRelayNodes(roomId?: string) {
    const poolNodes = this.relayPool ? this.relayPool.listNodes() : [];
    const currentId = roomId ? this.roomRelayNode.get(roomId) : undefined;
    return poolNodes.map((n, idx) => ({
      id: n.id,
      region: n.region,
      label: `${n.region} (${n.id})`,
      endpoint: `${n.protocol}://${n.host}`,
      rttMs: Math.round(n.rttMs),
      lossPct: n.healthy ? 0 : 100,
      loadPct: n.capacity ? Math.min(100, Math.round((n.activeSessions / n.capacity) * 100)) : 0,
      available: n.healthy,
      recommended: currentId ? n.id === currentId : idx === 0,
    }));
  }

  private hasShareActionPermission(deviceId: string, username: string, action: keyof SharePermissions): boolean {
    const dev = this.store.getDeviceById(deviceId);
    if (!dev) return false;
    return this.shares.canPerformAction(deviceId, username, dev.ownerId, action);
  }

  private requiredSharePermissionFor(type: string): keyof SharePermissions | null {
    if (type === "input.stylus" || type === "input.touch" || type === "input.shortcut" || type === "gamepad.state") {
      return "canInput";
    }
    if (type.startsWith("file.") || type === "clipboard.files") return "canTransferFiles";
    if (type.startsWith("pty.")) return "canRunTerminal";
    if (type === "power.cancel") return "canPowerControl";
    return null;
  }

  // --- helpers ------------------------------------------------------------

  private resolveDevice(username: string, msg: { deviceId?: string; code?: string }): DeviceRecord | null {
    if (msg.deviceId) {
      const d = this.store.getDeviceById(msg.deviceId);
      if (!d) return null;
      if (d.ownerId === username) return d;
      if (this.shares.getEffectiveAccess(d.id, username, d.ownerId).allowed) return d;
      return null;
    }
    if (msg.code) {
      return this.store.findDeviceByCode(msg.code);
    }
    return null;
  }

  private sendToMembers(room: Room, obj: unknown) {
    const raw = JSON.stringify(obj);
    for (const m of room.members.values()) {
      if (this.isOpen(m.ws)) m.ws.send(raw);
    }
  }

  private broadcastMembers(room: Room) {
    this.sendToMembers(room, {
      v: 1,
      type: "room.members",
      roomId: room.id,
      members: this.rooms.membersList(room),
      controllerId: room.controllerId,
    });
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
      if (state.username === device.ownerId && this.isOpen(ws)) {
        this.send(ws, { v: 1, type: "device.status", device: info });
      }
    }
  }

  private sendDevices(ws: RoleSocket, username: string) {
    const owned = this.store.listDevices(username).map((d) => ({
      id: d.id,
      name: d.name,
      os: d.os,
      online: d.online,
      lastSeen: d.lastSeen,
      pairingCode: d.pairingCode,
      shared: false,
    }));
    const seen = new Set(owned.map((d) => d.id));
    const sharedItems = [];
    for (const grant of this.shares.listSharesForUser(username)) {
      if (seen.has(grant.deviceId)) continue;
      const d = this.store.getDeviceById(grant.deviceId);
      if (!d) continue;
      seen.add(d.id);
      sharedItems.push({
        id: d.id,
        name: d.name,
        os: d.os,
        online: d.online,
        lastSeen: d.lastSeen,
        pairingCode: d.pairingCode,
        shared: true,
        shareRole: grant.role,
        shareOwner: grant.ownerId,
        permissions: grant.permissions,
      });
    }
    this.send(ws, { v: 1, type: "devices", items: [...owned, ...sharedItems] });
  }

  private isOpen(ws: unknown): ws is WebSocket {
    return !!ws && typeof (ws as WebSocket).readyState === "number" && (ws as WebSocket).readyState === WebSocket.OPEN;
  }

  private send(sock: RoleSocket, obj: unknown) {
    if (this.isOpen(sock)) sock.send(JSON.stringify(obj));
  }

  private maybeLockOnDisconnect(room: Room, actor: string) {
    const prefs = this.store.getDevicePreferences(room.deviceId);
    if (!prefs?.disconnectLock) return;
    if (room.agent && this.isOpen(room.agent)) {
      this.send(room.agent, { v: 1, type: "room.command.set", roomId: room.id, command: { kind: "lock" } });
    }
    this.store.audit("device.disconnect_lock", actor, { deviceId: room.deviceId, detail: `room=${room.id}` });
  }

  private onClose(sock: RoleSocket) {
    // Clean up any pending guest request held by this socket.
    for (const [gid, entry] of this.pendingGuestSockets) {
      if (entry.ws === sock) this.pendingGuestSockets.delete(gid);
    }
    const cState = this.controllers.get(sock);
    if (cState) {
      this.controllers.delete(sock);
      const affected = this.rooms.roomsOfController(sock);
      for (const r of affected) {
        if (r.members.size <= 1) {
          this.maybeLockOnDisconnect(r, cState.username);
        }
      }
      this.rooms.detachController(sock);
      for (const r of affected) {
        if (this.rooms.get(r.id)) this.broadcastMembers(r);
      }
      return;
    }
    const device = sock.__device;
    if (device) {
      if (this.agents.get(device.id) === sock) this.agents.delete(device.id);
      this.store.markOffline(device.id);
      const fresh = this.store.getDeviceById(device.id);
      if (fresh) this.broadcastDeviceStatus(fresh);
      this.rooms.detachAgent(sock);
      console.log(`[hub] agent offline: ${device.name}`);
    }
  }
}

export { RelayHub as Hub };
