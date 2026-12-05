# YoYoRemote Protocol（YRP）规范 v1

> 依据 `reverse-engineer-anything` skill 的协议分析工作流编写。
> 本规范描述 YoYoRemote 远程控制的报文格式，供实现互操作与抓包分析使用。

## 1. Overview（概述）

YRP 是 YoYoRemote 远程桌面系统的通信协议，采用**双平面**设计：

- **控制平面（Control Plane）**：基于 WebSocket 的 **JSON 文本帧**，承载登录、设备
  目录、房间（会话）编排、画质切换、输入事件、心跳与统计。
- **媒体平面（Media Plane）**：基于 WebSocket 的 **二进制帧**，承载被控端采集的屏幕
  视频帧（固定头 + RGBA 载荷）。

拓扑为三方：`控制端 ⇄ 服务器 ⇄ 被控端`。服务器负责账号、设备目录与房间编排，并充当
媒体/输入的中转节点。

> **命名依据（逆向证据）**：UU 远程真实客户端采用**房间制**模型——REST 端点
> `/api/v1/room/create`、`/room/join/by_device`、`/v2/room/join/share/by_code` 等，
> 串流信令房间号 `nrd_room_id`（websocketpp + socket.io EIO=4）。本协议的
> `room.*` 消息族与 `roomId` 字段即对齐该模型，详见
> `docs/uuremote-analysis.md` 第 6 节二进制证据摘要。

## 2. 传输层

| 项 | 值 |
| --- | --- |
| 底层 | TCP（WebSocket，RFC 6455） |
| 端点 | `ws://<host>:<port>/ws/agent`（被控端）、`ws://<host>:<port>/ws/controller`（控制端） |
| 默认端口 | `8787`（`PORT` 环境变量可覆盖） |
| 加密 | 生产环境应置于 TLS（`wss://`）之后；本地回环开发可明文 |
| 控制消息 | WebSocket **文本帧**，UTF-8 JSON |
| 媒体消息 | WebSocket **二进制帧**，见 §5 |

WebSocket 文本/二进制帧的天然分帧特性被用作消息边界：一条文本帧 = 一条控制消息，
一条二进制帧 = 一个媒体帧（含完整头 + 载荷，不跨帧拆分）。

## 3. 控制平面消息格式

每条控制消息均为 JSON 对象，必含两个字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `v` | number | 协议版本，当前恒为 `1` |
| `type` | string | 消息类型标识（见下） |

其余字段随 `type` 而定。消息按方向与角色分为四组（对应 `packages/protocol/src/types.ts`
中的判别联合）：`AgentMessage`、`ServerToAgentMessage`、`ControllerMessage`、
`ServerToControllerMessage`。

### 3.1 被控端 → 服务器（AgentMessage）

| type | 字段 | 说明 |
| --- | --- | --- |
| `hello` | `username`, `password`, `deviceName`, `os` | 注册/认证请求 |
| `heartbeat` | — | 保活心跳 |
| `room.ready` | `roomId`, `width`, `height`, `fps` | 房间就绪，上报采集参数 |
| `room.ended` | `roomId`, `reason` | 房间结束（被动） |
| `input.ack` | `roomId`, `seq`, `applied` | 输入事件已应用回执 |
| `stats` | `fps`, `inputCount`, `uptimeMs` | 周期统计 |

### 3.2 服务器 → 被控端（ServerToAgentMessage）

| type | 字段 | 说明 |
| --- | --- | --- |
| `auth.ok` | `token`, `deviceId`, `pairingCode` | 认证成功 |
| `auth.fail` | `reason` | 认证失败 |
| `room.request` | `roomId`, `quality` | 开始房间（初始画质） |
| `room.cancel` | `roomId`, `reason` | 取消房间 |
| `room.end` | `roomId` | 结束房间 |
| `room.ended` | `roomId`, `reason` | 房间已结束（含原因） |
| `room.quality.set` | `roomId`, `quality` | 运行中切换画质 |
| `input` | `roomId`, `seq`, `event` | 注入输入事件（`event` 见 §4） |

### 3.3 控制端 → 服务器（ControllerMessage）

| type | 字段 | 说明 |
| --- | --- | --- |
| `login` | `token` | 用 bearer token 登录 |
| `devices.list` | — | 拉取设备列表 |
| `room.join` | `deviceId?` 或 `code?` | 加入房间（二选一） |
| `input` | `roomId`, `seq`, `event` | 发送输入事件 |
| `room.quality` | `roomId`, `quality` | 切换画质 |
| `room.end` | `roomId` | 结束房间 |

### 3.4 服务器 → 控制端（ServerToControllerMessage）

| type | 字段 | 说明 |
| --- | --- | --- |
| `auth.ok` | `user: { username }` | 登录成功 |
| `auth.fail` | `reason` | 登录失败 |
| `devices` | `items: DeviceInfo[]` | 设备列表 |
| `device.status` | `device: DeviceInfo` | 单设备在线状态推送 |
| `room.joined` | `room: RoomMeta` | 房间建立 |
| `room.ended` | `roomId`, `reason` | 房间结束 |
| `input.ack` | `roomId`, `seq`, `applied`, `rttMs` | 输入回执（含往返时延） |
| `stats` | `fps`, `inputCount` | 统计 |
| `error` | `code`, `message` | 错误（`code` 见 §6） |

### 3.5 数据结构

**DeviceInfo**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 设备唯一 ID（UUID） |
| `name` | string | 设备显示名 |
| `os` | string | 操作系统标识 |
| `online` | boolean | 是否在线 |
| `lastSeen` | number | 最后心跳时间戳（ms） |
| `pairingCode` | string | 6 位快速配对码（每次 agent 连接轮换） |

**RoomMeta**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `roomId` | string | 房间 ID（UUID） |
| `deviceId` | string | 目标设备 ID |
| `deviceName` | string | 目标设备名 |
| `width` / `height` | number | 采集分辨率 |
| `quality` | string | 画质档位（见 §4.1） |

## 4. 输入事件（InputEvent）

`input` / `input.ack` 消息中的 `event` 字段为如下判别联合之一（`kind` 区分）：

| kind | 字段 | 说明 |
| --- | --- | --- |
| `mouse.move` | `x`, `y` | 鼠标移动（远端桌面像素坐标） |
| `mouse.down` / `mouse.up` | `button`(0/1/2), `x`, `y` | 鼠标按键 |
| `mouse.wheel` | `deltaX`, `deltaY`, `x`, `y` | 滚轮 |
| `key.down` / `key.up` | `code`, `key`, `modifiers{ctrl,shift,alt,meta}` | 键盘（DOM `KeyboardEvent.code`/`key`） |

`seq` 为控制端单调递增序号，用于 `input.ack` 对齐与 RTT 测量。

### 4.1 画质档位（Quality）

`room.quality` / `room.quality.set` 取以下枚举之一，对应 `QUALITY_PRESETS`
（档位命名对齐 UU 远程客户端 dex 字符串中的真实档位：极致省流/高清/超清/原画；
产品端另有「自动」「自定义」选项与会员专属档，本克隆暂不实现）：

| id | label | fps | scale |
| --- | --- | --- | --- |
| `saver` | 极致省流 | 5 | 0.5 |
| `hd` | 高清 | 10 | 0.75 |
| `uhd` | 超清 | 15 | 1 |
| `master` | 原画 | 24 | 1 |

## 5. 媒体平面帧格式（二进制）

媒体帧为单条 WebSocket 二进制帧，结构 = **32 字节固定大端头 + RGBA 载荷**：

| Offset | Size | Field | 说明 |
| --- | --- | --- | --- |
| 0 | 4 | Magic | `0x59524D31`（ASCII "YRM1"） |
| 4 | 1 | Version | 协议版本（当前 `1`） |
| 5 | 1 | Type | `1` = RGBA 视频帧 |
| 6 | 2 | Flags | bit0 关键帧（KEYFRAME），bit1 低延迟（LOW_LATENCY） |
| 8 | 4 | Seq | 单调帧序号（uint32） |
| 12 | 4 | Timestamp | 采集时间戳 ms（uint32，2^32 回绕） |
| 16 | 4 | RoomId | 所属房间 ID 的 FNV-1a 32 位哈希 |
| 20 | 4 | Width | 帧宽（像素，uint32） |
| 24 | 4 | Height | 帧高（像素，uint32） |
| 28 | 4 | PayloadLen | 载荷字节数（= Width·Height·4，uint32） |
| 32 | .. | Payload | RGBA 像素数据（每像素 4 字节，R/G/B/A） |

约束：
- 所有整数为**大端**（big-endian）。
- `PayloadLen` 必须等于 `Width·Height·4`，否则编码端抛错、解码端判为非法。
- magic 或 version 不匹配、或缓冲不足以容纳头 + 载荷时，解码返回 `null`（非法帧）。

参考解析伪代码：

```text
if len < 32 or read_u32be(0) != 0x59524D31: reject
version = u8@4;  if version != 1: reject
type    = u8@5
flags   = u16be@6
seq     = u32be@8
ts      = u32be@12
room    = u32be@16
w       = u32be@20
h       = u32be@24
plen    = u32be@28
if len < 32 + plen: reject
payload = bytes[32 .. 32+plen)
```

## 6. 房间与编排流程

1. **注册/登录**：被控端 `hello`（凭据）→ 服务器校验 → `auth.ok`（deviceId、配对码）。
   控制端经 HTTP `/api/login` 取 token，再经 WS `login` 上线。
2. **设备目录**：控制端 `devices.list` → `devices`；设备上下线经 `device.status` 推送。
3. **加入房间**：控制端 `room.join`（deviceId 或 code）→ 服务器定位 agent →
   `room.request` → agent `room.ready` → 服务器 `room.joined`（含 RoomMeta）。
4. **媒体流**：agent 采集屏幕 → 编码为 §5 二进制帧 → 服务器原样中继 → 控制端解码渲染。
5. **输入**：控制端 `input`（seq + event）→ 服务器中继 → agent 注入 → `input.ack` →
   服务器回控制端 `input.ack`（含 rttMs）。
6. **画质/结束**：`room.quality` 运行中切换；`room.end` 任一侧发起即双向 teardown。

## 7. 错误处理

服务器向控制端下发 `error` 消息，`code` 取值：

| code | 含义 |
| --- | --- |
| `bad_request` | 请求格式错误 |
| `unauthorized` | 未登录 / token 无效 |
| `device_not_found` | 设备不存在或配对码错误 |
| `device_offline` | 设备不在线 |
| `room_not_found` | 房间不存在 |
| `internal` | 内部错误 |

## 8. 互操作性备注

- 控制平面为 JSON，字段向前兼容建议只增不改；`v` 用于大版本协商。
- 媒体帧固定头便于编写抓包 dissector（参见 skill 附带的 Wireshark Lua 模板）。
- 编解码参考实现：`packages/protocol/src/frame.ts`（`encodeVideoFrame` /
  `decodeHeader` / `roomIdHash`）。
