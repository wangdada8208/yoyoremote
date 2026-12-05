<img src="assets/icon.svg" width="64" height="64" alt="">

# YoYoRemote

> 免费开源的远程桌面控制 —— 基于对网易 **UU 远程** 技术方案的逆向分析复刻。
> 三方拓扑（被控端 Agent + 服务器 + 控制端 Web UI）、控制/媒体双平面、四档画质，
> 力求与 UU 远程的技术方案与前端 UI 保持一致。

## 项目状态

- ✅ 协议层（`packages/protocol`）：控制信令类型 + 32 字节二进制媒体帧编解码
- ✅ 服务器（`packages/server`）：账号 / 设备 / 会话 / WebSocket 中转 Hub
- ✅ 被控端（`packages/agent`）：屏幕采集 + 输入注入（合成帧占位，预留 X11/ffmpeg + xdotool 真实桌面适配），断线自动重连（指数退避）
- ✅ 控制端 Web UI（`apps/controller`）：登录、设备列表、canvas 远程控制、画质选择、全屏、统计
- ✅ 端到端测试（`scripts/e2e.ts`）+ 单元测试（`test/`）+ UI 集成测试（`scripts/ui-dom-test.mjs`）+ UI 集成测试（`scripts/ui-dom-test.mjs`）+ 断线重连测试（`scripts/reconnect-test.mjs`）+ UI 集成测试（`scripts/ui-dom-test.mjs`）
- ✅ 逆向分析文档（`docs/uuremote-analysis.md`）+ 协议规范（`docs/protocol-spec.md`）

## 目录结构

```
yoyoremote/
├── apps/
│   └── controller/          # 控制端 Web UI（登录/设备列表/远程会话）
│       ├── index.html
│       ├── style.css
│       └── app.js
├── packages/
│   ├── protocol/            # 共享协议：类型 + 二进制帧 codec
│   │   └── src/{types,frame,index}.ts
│   ├── server/              # 服务器：store/auth/rooms/hub + HTTP/WS 入口
│   │   └── src/{store,auth,rooms,hub,index}.ts
│   └── agent/               # 被控端：capture/input 适配 + WS 客户端
│       └── src/{index,capture,input}.ts
├── scripts/
│   ├── e2e.ts               # 端到端冒烟测试（合成 agent + 控制端）
│   ├── session.ts           # 真实 agent 全会话测试（帧流 + 输入 ack）
│   ├── smoke.ts             # 真实 agent 注册/在线测试
│   ├── ui-dom-test.mjs      # UI 集成测试（happy-dom 驱动真实控制端页面）
│   └── reconnect-test.mjs   # 断线重连测试（杀服务器→重启→agent 自动重连）
├── test/
│   └── protocol.test.ts     # 协议单元测试
└── docs/
    ├── uuremote-analysis.md # UU 远程技术方案逆向分析
    └── protocol-spec.md     # YRP 协议规范 v1
```

## 快速开始

要求 **Node.js ≥ 22.6**（利用原生 TypeScript type-stripping，无需构建步骤）。

```bash
npm install          # 安装依赖（仅 ws）

# 1. 启动服务器（默认 8787 端口，同时托管 Web UI）
npm run server

# 2. 浏览器打开 http://localhost:8787/ 注册并登录一个账号

# 3. 另开终端，用刚注册的账号启动被控端 agent（断线会自动重连）
npm run agent -- --server ws://localhost:8787 --user alice --pass secret --name my-desktop

# 4. 回到浏览器：设备列表中出现 my-desktop，点「远程控制」即可
```

## 测试

```bash
npm test                # 单元测试（协议 codec）
npm run e2e             # 端到端：注册 + 设备列表 + 会话 + 帧流 + 输入 ack + teardown
npm run ui:test         # UI 集成测试：真实页面跑通 登录→设备→会话→画质→结束
npm run test:reconnect  # 断线重连：杀服务器→重启→agent 自动重连上线
node scripts/session.ts # 真实 agent 全会话验证
node scripts/smoke.ts   # 真实 agent 注册/在线验证
```

## 核心设计

- **控制平面**：WebSocket JSON 消息，按角色/方向划分为 `AgentMessage`、
  `ServerToAgentMessage`、`ControllerMessage`、`ServerToControllerMessage`。
- **媒体平面**：被控端采集屏幕 → 32 字节固定头 + RGBA 载荷的二进制帧 → 服务器原样
  中继 → 控制端解码渲染。
- **画质档位**：极致省流(5fps/0.5x) / 高清(10fps/0.75x) / 超清(15fps/1x) / 原画(24fps/1x)
  （命名对齐 UU 远程客户端真实档位），房间建立与运行中均可切换。
- **输入注入**：控制端鼠标/键盘/滚轮事件编码为协议 `InputEvent`，带单调 `seq`，
  agent 注入后回 `input.ack`，服务器据此测量 RTT。
- **可靠性**：agent 断线后指数退避自动重连并重新注册设备；同设备重复上线会踢掉
  旧连接（避免双开抢设备）；会话中断时控制端 UI 自动回落并提示。

详细协议见 [`docs/protocol-spec.md`](docs/protocol-spec.md)，逆向分析见
[`docs/uuremote-analysis.md`](docs/uuremote-analysis.md)。

## 说明

本仓库为学习/研究目的的开源复刻，UU 远程为网易闭源商业产品；具体私有报文编码与
服务器实现未公开，本项目的报文格式为自行设计的等价方案并通过编解码器 + 测试验证。

Created with [T3 Code](https://t3.codes).