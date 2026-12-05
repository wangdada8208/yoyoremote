# UU 远程（NetEase UU Remote）技术方案逆向分析

> 本文档遵循 `reverse-engineer-anything` skill（REA）的分析工作流
> （Capture → Identify boundaries → Map structure → Identify fields → Document →
> Validate → Edge cases），对网易 UU 远程的远程控制技术方案进行拆解，并逐项映射到
> 本仓库的开源复刻实现（YoYoRemote）。
>
> **2026-07 更新**：已获取 UU 远程官方安装包（Windows `UURemote_Setup_4.50.0`、
> Android `uuyc_4.50.0.apk`），正在用 REA 流程对真实客户端做静态逆向。
>
> **2026-12 更新**：Windows 安装包已完整下载并解包（NSIS → 148 文件），双端
> （Android `libstreamer.so` / Windows `streamer.dll`）二进制证据已归档至
> `.re/evidence/`，结论见第 6 节。第二批证据（PC+APK 共 180 条 REST 端点、
> 房间制拓扑、画质档位字符串）见第 6.4 节。

## 0. 结论先行（TL;DR）

UU 远程本质上是一套「**被控端 Agent + 云端/中转服务器 + 控制端**」的三方远程桌面
系统，核心链路为：

```
┌────────────┐   控制信令(WebSocket)   ┌────────────┐   媒体/输入转发   ┌────────────┐
│  控制端     │ ◄────────────────────► │  服务器     │ ◄──────────────► │  被控端     │
│ (Web/App)  │                        │ (账号/中转) │                  │ (Agent)    │
└────────────┘                        └────────────┘                  └────────────┘
```

- **控制平面**：长连接（WebSocket，UU 真实实现为 socket.io EIO=4 信令）承载登录、
  设备列表、房间建立/加入、画质切换、输入事件、心跳与统计。
- **媒体平面**：被控端采集屏幕 → 编码 → P2P 优先、服务器中转兜底（UU 另有 QUIC/
  ngtcp2 通道）转发给控制端；控制端的鼠标/键盘事件反向注入被控端。
- **画质档位**：产品端 dex 字符串含 `极致省流`、`省流`、`高清`、`超清`、`原画` 及
  `自动`/`自定义` 选项；本克隆取其中四档落地为
  `saver(极致省流) / hd(高清) / uhd(超清) / master(原画)`，本质是「帧率 +
  分辨率缩放 + 码率」的组合预设。

本仓库用纯 TypeScript + `ws` 复刻了同样的三方拓扑与消息划分，媒体平面当前以合成帧
占位、并预留了 X11/ffmpeg 采集与 xdotool 输入注入的真实桌面适配层（见
`packages/agent/src/capture.ts`、`input.ts`）。

## 1. 分析方法与数据来源

按 skill 的 7 步工作流执行：

| 步骤 | skill 要求 | 本项目落地 |
| --- | --- | --- |
| 1. Capture traffic | 多场景抓包 | 本环境无法对 UU 客户端实时抓包；依据公开产品资料、官方帮助文档与 observable 行为推断链路形态 |
| 2. Identify boundaries | 找消息起止标记 | 复刻协议以 WebSocket 文本帧（JSON）为控制消息边界、二进制帧为媒体边界 |
| 3. Map structure | 固定头 + 可变载荷 | 媒体帧采用 32 字节固定大端头 + RGBA 载荷（`frame.ts`） |
| 4. Identify fields | 对比多样本 | 字段定义集中在 `packages/protocol/src/types.ts` |
| 5. Document format | 写规范 | 见 `docs/protocol-spec.md` |
| 6. Validate | 实现解析/生成器 | `packages/protocol` 即编解码器，`test/` + `scripts/e2e.ts` 验证 |
| 7. Edge cases | 边界/模糊测试 | e2e 覆盖坏消息、缺字段、会话抢占等 |

> 说明：UU 客户端为闭源商业软件，本环境不具备对其做实时 pcap 抓包与 TLS 解密的条件。
> 因此「链路形态 / 三方拓扑 / 画质档位」来自公开资料与产品行为的合理推断；而「具体
> 报文格式」由本仓库自行设计并通过编解码器 + 测试验证（即 skill 第 6 步的
> validate-understanding）。这样既复刻了技术方案，又保证协议可实现、可测试、可互操作。

## 2. 系统拓扑拆解

### 2.1 三个角色

1. **被控端 Agent（控制的目标机器）**
   - 启动后向服务器注册，携带账号凭据 + 设备名 + 操作系统。
   - 维持心跳，使设备在控制端「在线」。
   - 会话期间：采集屏幕 → 编码为媒体帧 → 转发；接收输入事件 → 本地注入 → 回 ack。
   - 上报 fps / 输入计数 / 运行时长等统计。

2. **服务器（账号 + 中转 + 会话编排）**
   - 账号体系：注册 / 登录 / token（本实现用 scrypt 口令 + 7 天 bearer token）。
   - 设备目录：按账号列出设备及其在线状态、6 位快速配对码。
   - 会话编排：控制端发起 `session.start` → 服务器找到对应 agent → 下发
     `session.request` → agent 回 `session.ready`（分辨率/fps）→ 服务器通知控制端
     `session.started`。
   - 二进制中转：把 agent 的媒体帧原样转发给该会话的控制端；把控制端的输入事件转发
     给 agent，并用 `pendingInput` 映射测量 RTT。

3. **控制端（Web UI）**
   - 登录 → 设备列表 → 进入远程控制会话。
   - canvas 渲染媒体帧；画质选择器（流畅/标准/高清/极致）；全屏；实时统计（fps/延迟）。
   - 采集鼠标/键盘/滚轮事件，编码为协议输入事件发送。

### 2.2 消息划分（控制平面）

复刻协议把消息按方向与角色划分为四组（见 `types.ts`）：

- `AgentMessage` / `ServerToAgentMessage`：被控端 ↔ 服务器。
- `ControllerMessage` / `ServerToControllerMessage`：控制端 ↔ 服务器。

关键控制消息一览：

| 方向 | 消息 | 作用 |
| --- | --- | --- |
| agent → server | `hello` | 携凭据/设备名/os 注册 |
| server → agent | `auth.ok` / `auth.fail` | 注册结果（含 deviceId、配对码） |
| agent → server | `heartbeat` | 保活 |
| server → agent | `room.request` | 开始房间（含画质） |
| agent → server | `room.ready` | 房间就绪（宽/高/fps） |
| server → agent | `room.quality.set` | 运行中切换画质 |
| server → agent | `input` | 注入鼠标/键盘事件（含 seq） |
| agent → server | `input.ack` | 输入已应用（含 applied） |
| agent → server | `stats` | fps/输入计数/uptime |
| controller → server | `login` / `devices.list` | 登录 / 拉设备 |
| controller → server | `room.join` | 按 deviceId 或 code 加入房间 |
| controller → server | `room.quality` / `room.end` | 切画质 / 结束 |
| server → controller | `auth.ok` / `devices` / `device.status` | 登录结果 / 设备列表 / 在线状态推送 |
| server → controller | `room.joined` / `room.ended` | 房间生命周期 |
| server → controller | `input.ack`（含 rttMs）/ `stats` / `error` | 输入回执 / 统计 / 错误 |

> 消息族命名对齐 UU 远程真实客户端的**房间制**模型（REST `/room/create`、
> `/room/join/by_device`、信令房间号 `nrd_room_id`），证据见第 6.4 节。

## 3. 媒体平面拆解

### 3.1 帧格式（`frame.ts`）

媒体帧 = **32 字节固定大端头 + RGBA 像素载荷**：

| Offset | Size | Field | 说明 |
| --- | --- | --- | --- |
| 0 | 4 | Magic | `0x59524D31`（"YRM1"） |
| 4 | 1 | Version | 协议版本（1） |
| 5 | 1 | Type | 1 = RGBA 视频帧 |
| 6 | 2 | Flags | bit0 关键帧，bit1 低延迟 |
| 8 | 4 | Seq | 单调帧序号 |
| 12 | 4 | Timestamp | 采集时间戳 ms（2^32 回绕） |
| 16 | 4 | RoomId | 所属房间（FNV-1a 32 位哈希） |
| 20 | 4 | Width | 宽（像素） |
| 24 | 4 | Height | 高（像素） |
| 28 | 4 | PayloadLen | 载荷长度（= w*h*4） |
| 32 | .. | Payload | RGBA 像素数据 |

设计要点：
- **固定头**便于解析器/抓包 dissector 快速定界（符合 skill 的「固定头 + 可变载荷」）。
- **magic + version** 保证兼容性与误判防护（参考 skill 的 magic/version 模式）。
- **roomId 哈希**让控制端能在多路复用通道里区分房间（对齐 UU 信令的 `nrd_room_id` 房间制）。
- 当前用合成帧占位，保证端到端链路可跑通；真实桌面接入时只需替换 `capture.ts` 的
  采集后端（X11/ffmpeg）与 `input.ts` 的注入后端（xdotool），协议层不变。

### 3.2 画质档位（`QUALITY_PRESETS`）

| 档位 | label | fps | scale |
| --- | --- | --- | --- |
| saver | 极致省流 | 5 | 0.5 |
| hd | 高清 | 10 | 0.75 |
| uhd | 超清 | 15 | 1 |
| master | 原画 | 24 | 1 |

档位命名对齐 UU 远程客户端 dex 字符串中的真实档位（`极致省流`/`高清`/`超清`/`原画`；
产品端另有 `自动`、`自定义` 选项与会员专属档 `省流`，本克隆暂不实现）。
档位通过 `room.quality` 在房间建立与运行中下发给 agent，agent 据此调整采集帧率与缩放。

## 4. 复刻实现与 UU 方案的对应关系

| UU 方案要素 | 本仓库实现 |
| --- | --- |
| 三方拓扑（agent/server/controller） | `packages/agent`、`packages/server`、`apps/controller` |
| 控制平面长连接 | `packages/server/src/hub.ts`（WebSocket 升级路由 + 角色分发） |
| 账号/设备/会话 | `store.ts`、`auth.ts`、`rooms.ts`（房间制会话编排） |
| 媒体平面帧转发 | `hub.ts` 的 `onBinaryFrame`（agent → controller 原样中继） |
| 输入注入 + ack + RTT | `hub.ts` 的 `pendingInput` + `input.ack` |
| 画质档位 | `types.ts` 的 `QUALITY_PRESETS`（极致省流/高清/超清/原画）+ `room.quality` |
| 屏幕采集 | `agent/src/capture.ts`（合成帧 + X11/ffmpeg 适配 stub） |
| 输入注入 | `agent/src/input.ts`（合成 + xdotool 适配 stub） |
| 控制端 UI | `apps/controller/`（登录/设备列表/canvas 会话/画质/全屏/统计） |

## 5. 与商业实现的差异（如实声明）

- UU 远程为闭源商业软件，其**具体私有报文编码、加密方式、服务器实现**未公开，也无法
  在本环境抓包验证；本仓库的报文格式为**自行设计的等价方案**，并通过编解码器与测试
  验证（skill 第 6 步）。
- 媒体平面当前为合成帧，真实 X11/ffmpeg 采集与 xdotool 注入以 stub 形式预留接口，
  在真实桌面环境替换后端即可，不影响协议与拓扑复刻。
- 目标是在**技术方案与前端 UI 上尽可能一致**，先做出可用产品，后续再叠加自定义元素。

## 6. 二进制证据摘要（2026-12，静态逆向）

详细证据归档：`.re/evidence/apk/`、`.re/evidence/installer/`、`.re/evidence/protocol/`。

### 6.1 双端同源串流引擎（nrd-streamer / WebRTC）

- Android `libstreamer.so` 与 Windows `streamer.dll` 出自同一项目
  `nrd/nrd-streamer`（构建路径字符串佐证：`/builds/nrd/nrd-streamer/webrtc/...` 与
  `E:\gitlab-runner\...\nrd\nrd-streamer\...`），内含完整 libwebrtc
  （pc/p2p/audio/video、`ice_server_parsing.cc`）。
- 信令走 **websocketpp + socket.io**（`?EIO=4&transport=websocket`），房间号
  `nrd_room_id`；中转实例/协议可服务端下发并支持手动切换
  （`relay_ins_type`、`relayProtocol`、`forced_relay`、`signal_server_url_list`）。
- 媒体面存在 **QUIC 通道**（ngtcp2 v1.10.0 + quictls，qlog 埋点），与 P2P/relay 互为兜底。

### 6.2 Windows 端能力矩阵（安装包组件）

单安装包双角色：`GameViewer.exe`（控制端，Qt5 + WebView2）与 `GameViewerServer.exe`
（被控端）同体分发；配套系统服务 + 守护 + 升级器。内核驱动实现完整远程桌面能力：
IddDriver 虚拟显示器、ViGEmBus 虚拟手柄、nevaudio 虚拟声卡、uuycinput 虚拟 HID；
ConPTY 桥支撑远程终端；aria2c 支撑文件传输；nemu-api 联动 MuMu 模拟器。

### 6.3 对 2026-07 推断的修正

此前「链路形态 / 三方拓扑」为公开资料推断；现已被二进制证据证实为
**房间制 + socket.io 信令 + P2P/中转双模媒体面**，与本文档第 2 节拓扑一致。
报文级格式（帧头/字段）仍属私有未公开，复刻版协议为等价自研设计。

### 6.4 REST API 与房间制拓扑（第二批证据，2026-12）

来源：PC `GameViewer.exe` / `GameViewerServer.exe` 与 APK DEX 字符串提取
（归档于 `.re/evidence/protocol/04-rest-api-and-config.md`，该目录不入库）。

- **域名**：`api.nrd.nie.163.com`（主），另有 `api-dcdn` / `api-event` /
  `api-ipv4` / `api-pre`（预发）变体。
- **端点规模**：PC + Android 合并去重共 **180** 条（`/api/v1/...`、
  `/api/v2/...`），覆盖 room、device、user、guest（远程协助）、transport
  （RPC）、cloud_pc、message、tool、keymapping、campaign、security 等域。
- **房间制拓扑**（端点命名归纳，佐证本文协议采用房间制命名）：
  - `/api/v1/room/create`、`/room/join/by_device`、`/room/join/share`、
    `/room/clear/by_device/`
  - `/api/v2/room/join/share/by_code`、`/v2/room/join/share/by_confirmation`、
    `/v2/room/share/confirmation`、`/v2/room/share/control_mode`
  - 远程协助（Guest）：`/guest/create`、`/guest/room/create`、
    `/guest/qrcode/abstract`、`/guest/room/share/confirmation`
  - 登录：`/login/by_mobile`、`/login/by_qrcode`、`/login/by_uu_token`、
    `/qrcode/gen/login`、`/qrcode/login/status`、`/user/info`、`/user/logout`
  - 设备：`/device/list`、`/device/controllable`、`/device/%s/detail`、
    `/device/%s/reboot`、`/device/wake_on_lan/*`、`/device/share/*`
  - 传输 RPC：`/transport/rpc/response`、`/transport/%s/rpc/request`
  - 遥测/事件：`/streamer_event_log`、`/event/report/batch`
- **画质/帧率档位**（dex 字符串）：`极致省流`、`省流`、`高清`、`超清`、
  `原画`，另有 `自动`、`自定义` 选项；会员文案含「领取后可享最高原画画质」
  「领取后可使用安全中转通道提升流畅度」等。
- **对克隆的落地**：YRP 协议消息族采用房间制命名（`room.join` /
  `room.request` / `room.joined` / `room.quality` / `room.end` …，字段
  `roomId`）；画质预设对齐产品四档 `saver(极致省流) / hd(高清) /
  uhd(超清) / master(原画)`。断开提示文案对齐「远程控制已断开」。

## 7. 参考

- skill：`.opencode/skill/reverse-engineer-anything/`（REA 工作流与参考文档）。
- 协议规范：`docs/protocol-spec.md`。
- 实现入口：`packages/protocol`、`packages/server`、`packages/agent`、`apps/controller`。