# YoYoRemote v2 — Master Spec & Wire Contract

> 状态：**FROZEN**（v2 基线冻结于本次提交）。协议字段的唯一真源是
> `packages/protocol/src/{frame,types,index}.ts`；本文描述其设计意图、二进制布局、
> 编排流程与竞品对比。任何字段改名必须先在架构评审提出，再改协议包与本文。
>
> 兼容性铁律：`PROTOCOL_VERSION = 1`，YRM1 32 字节头**逐字节不变**；v2 只新增
> `type` 取值与新增控制消息字段。v1 对端遇到未知 `type` 直接忽略该二进制帧，
> 遇到未知控制字段直接忽略该键 —— 因此 v1/v2 可混跑，无协商握手。

---

## 1. 设计目标（对齐 UU 远程 4.50 并超越）

| 维度 | 目标 | 落地手段 |
| --- | --- | --- |
| 性能 | 静态桌面带宽 ≤ v1 的 15%；输入到像素 RTT 目标 < 80ms（局域网 < 40ms） | 脏矩形 64×64 tile diff + deflate；WebRTC DataChannel 优先；ABR 自适应帧率/画质 |
| 协议优雅 | 单一二进制头 + 类型标签，无握手、无版本协商 | 32B 固定大端头（§2），所有媒体类型共用 |
| 安全 | 端到端加密默认开启，服务器零知识 | ECDH P-256 + AES-256-GCM（§7），`E2EE_WRAPPED` 帧 |
| 体验 | 多屏、剪贴板、文件、终端、远程协助、多人观看 | §3.3 全部以控制消息实现，UI 无特例分支 |
| 兼容 | 与 UU 4.50 房间制/工具条/画质档位语义对齐 | `room.*` 消息族、四档 + `自动` 画质（§6） |

逆向依据见 `docs/uuremote-analysis.md`：房间制模型（`/api/v1/room/create`、
`/room/join/by_device`、`/v2/room/join/share/by_code`、`nrd_room_id` 信令房间号）、
双端同源串流引擎 `nrd/nrd-streamer`（内含 libwebrtc）、P2P 优先 + 中转兜底
（`relay_ins_type` / `forced_relay` / QUIC-ngtcp2 通道）、ConPTY 远程终端、
aria2c 文件传输、ViGEmBus 虚拟手柄、IddDriver 虚拟显示器。v2 把上述能力映射为
**开放、可自托管、可测试**的协议，而不是私有报文。

---

## 2. 媒体平面 v2（Media Plane）

### 2.1 帧头（32 字节，大端，所有类型共用）

| Offset | Size | Field | 说明 |
| --- | --- | --- | --- |
| 0 | 4 | Magic | `0x59524D31`（ASCII `"YRM1"`） |
| 4 | 1 | Version | 协议版本，恒为 `1` |
| 5 | 1 | Type | 见 §2.2 |
| 6 | 2 | Flags | bit0 KEYFRAME，bit1 LOW_LATENCY，bit2 COMPRESSED，bit3 ENCRYPTED |
| 8 | 4 | Seq | 单调帧序号（uint32，回绕） |
| 12 | 4 | Timestamp | 采集时间戳 ms（uint32，2^32 回绕） |
| 16 | 4 | RoomId | 房间 ID 的 FNV-1a 32 位哈希 |
| 20 | 4 | Width | 语义随 Type 变化（§2.3） |
| 24 | 4 | Height | 语义随 Type 变化（§2.3） |
| 28 | 4 | PayloadLen | 载荷字节数 |
| 32 | .. | Payload | 见各类型布局 |

设计要点：

- **头里不加密的路由字段**：`RoomId`/`Seq`/`Width`/`Height` 明文，使中转服务器在
  不解密的前提下完成扇出与背压丢弃（§3.3）。
- **无跨帧分片**：一条 WebSocket 二进制帧 = 一个完整媒体帧。大文件走 `FILE_CHUNK`
  分片（§5.1），不引入通用分片层。
- **magic/version 防护**：不匹配即判非法帧（`decodeHeader` 返回 `null`），
  便于 Wireshark dissector 与模糊测试收敛。

### 2.2 类型表

| Type | 名称 | Payload | Flags 约束 |
| --- | --- | --- | --- |
| 1 | `VIDEO_RGBA` | RGBA8888，`len = W*H*4` | 首帧 KEYFRAME |
| 2 | `VIDEO_TILE_DIFF` | 脏矩形 tile 数组（§2.4） | 可选 COMPRESSED |
| 3 | `VIDEO_JPEG` | JPEG 码流（SOI..EOI） | 每帧独立 KEYFRAME |
| 4 | `VIDEO_H264` | 单个 access unit | 含 IDR 时 KEYFRAME |
| 5 | `AUDIO_OPUS` | 单个 Opus 包（≤1276 B） | — |
| 6 | `FILE_CHUNK` | 文件分片（§5.1） | bit0 LAST |
| 7 | `E2EE_WRAPPED` | 加密的内层 YRM1 帧（§7） | ENCRYPTED 必置 |

### 2.3 Width/Height 的按类型语义

为避免新增头部字段破坏兼容，`Width`/`Height` 复用为按类型语义：

| Type | Width | Height |
| --- | --- | --- |
| `VIDEO_RGBA` / `VIDEO_TILE_DIFF` | 全帧宽（像素） | 全帧高（像素） |
| `VIDEO_JPEG` / `VIDEO_H264` | 编码图像宽 | 编码图像高 |
| `AUDIO_OPUS` | 声道数（1 或 2） | 采样率 Hz |
| `FILE_CHUNK` | 传输 ID 哈希（FNV-1a） | 本块最大字节数 |
| `E2EE_WRAPPED` | 内层帧宽（明文可读） | 内层帧高 |

> 约定：`VIDEO_TILE_DIFF` 的 `Width/Height` **始终是全帧尺寸**，即使本帧只有少量
> 脏 tile。解码端据此分配画布，tile 坐标落在全帧像素坐标系内并被裁剪到 `[0,W)×[0,H)`。

### 2.4 `VIDEO_TILE_DIFF` 载荷布局

```
u16   tileCount                 // 0..65535
repeat tileCount:
  u16   x                       // tile 左上角，全帧像素坐标
  u16   y
  u16   tileW
  u16   tileH
  u8    codec                   // 0 = raw RGBA8888, 1 = deflate-raw
  u32   dataLen
  bytes data[dataLen]
```

约束：

- `codec=0`：`dataLen === tileW * tileH * 4`，行主序，每像素 4 字节 R/G/B/A。
- `codec=1`：`data` 是该 tile 矩形原始 RGBA 字节的 **zlib raw deflate**
  （Node `zlib.deflateRawSync(level)`；浏览器 `DecompressionStream('deflate-raw')`，
  解码侧同时接受 `'deflate'` 与 `'deflate-raw'` 以兼容旧实现）。
- tile 可以任意尺寸（不必是 64 的整数倍），但编码器默认以 **64×64** 网格切分脏区域，
  并把相邻脏 tile 合并成脏矩形（rect merging），以压低头部开销。
- `tileCount === 0` 是合法的「空帧」（无变化），用于 ABR 在静止画面下省带宽。
- 强制 KEYFRAME：当 `flags.KEYFRAME` 置位时，编码器必须发送**全帧单 tile**
  （`x=0,y=0,tileW=W,tileH=H`），保证解码端可从任意帧恢复完整画面。

### 2.5 编码器脏区域策略（agent 侧）

1. 上一帧快照 vs 当前帧逐 64×64 块比较（`Uint32Array` 差分，容差 0）。
2. 脏块并集生成脏矩形列表，再做贪心行合并（同 y 行相邻块合并）。
3. 每个矩形按 §2.4 输出；默认 `codec=1`，但若压缩后 `dataLen` 反而大于 raw
   （噪声/视频块），退回 `codec=0` —— 逐 tile 择优。
4. 单帧脏区域超过全帧 60% 时，整帧按 `VIDEO_JPEG`（或 `VIDEO_H264`）发送，
   避免 tile 头开销压过收益。

---

## 3. 控制平面 v2（Control Plane）

### 3.1 平面划分

- **控制平面**：WebSocket 文本帧，UTF-8 JSON，一帧一消息。字段只增不改，
  `v` 恒为 `1`。
- **媒体平面**：WebSocket 二进制帧，YRM1 头 + 载荷。
- 两条平面共用同一 WS 连接（`/ws/agent`、`/ws/controller`），避免额外握手延迟。
- **P2P 优化通道**：WebRTC DataChannel（binary ordered）承载媒体平面帧，
  控制平面始终留在 WS 上（信令本身需要服务器）。见 §3.2。

### 3.2 WebRTC P2P 与无缝 WS 兜底

```
controller                                server                              agent
   │  ws: login / devices.list / room.join  │                                   │
   │───────────────────────────────────────►│  room.request                    │
   │                                        │──────────────────────────────────►│
   │  room.joined (RoomMeta)                │  room.ready (w,h,fps)            │
   │◄───────────────────────────────────────│◄──────────────────────────────────│
   │  rtc.offer(sdpo)                       │                                   │
   │───────────────────────────────────────►│ rtc.offer (flat, roomId)         │
   │                                        │──────────────────────────────────►│
   │  rtc.answer                            │                                   │
   │◄───────────────────────────────────────│ rtc.answer                       │
   │  rtc.ice ⇄ rtc.ice                     │                                   │
   │=========== DataChannel (binary) ======│        (direct, ICE/STUN)        │=========== media ==========
```

规则：

1. **信令扁平化**：`rtc.*` 按 `roomId` 扁平中转，**不加** `relay`/`relay.to` 包装
   （coordinator 裁定 #12）。`from` 由服务器按 socket 身份注入，不信任客户端自述。
2. **传输优先级**：DataChannel 建立后媒体走 P2P；WS 媒体通道保持连接但停发，
   作为**热备**。P2P 在 3s 内未 `connected`，或连续 5s 无 DataChannel 心跳，
   则回落到 WS 中转并广播 `rtc.state {transport:"relay"}`。
3. **零中断切换**：切换期间 agent 同时向两个通道发同一 `Seq` 的帧；解码端按
   `Seq` 去重，先到的渲染，后到的丢弃。因此传输切换对画面是无缝的。
4. **UI 徽章**：`P2P 直连` / `中转通道` 由 `rtc.state.transport` 驱动；
   `E2EE` 盾牌由 §7 握手状态驱动。
5. **信令不依赖 P2P**：控制平面（输入、剪贴板、文件、终端）永远走 WS，
   P2P 挂了也不影响操作，只影响画质/延迟。

### 3.3 消息分类（v1 既有 + v2 新增）

| 族 | 消息 | 方向 | 作用 |
| --- | --- | --- | --- |
| 既有 | `hello` / `auth.ok` / `auth.fail` / `heartbeat` | agent↔server | 认证与保活 |
| 既有 | `room.ready` / `room.joined` / `room.ended` | server↔agent/controller | 房间生命周期 |
| 既有 | `input`（`mouse.move/down/up/wheel`、`key.down/up`） | controller→agent | 输入注入 |
| 既有 | `room.quality` / `room.command(.set/.ack)` | 双向 | 画质与工具条命令 |
| v2 | `rtc.offer` / `rtc.answer` / `rtc.ice` / `rtc.state` | 双向 | WebRTC 信令与传输态 |
| v2 | `e2ee.hello` / `e2ee.ack` | 双向 | 零知识密钥交换 |
| v2 | `guest.create` / `guest.created` / `room.confirm.request` / `room.confirm.reply` | 双向 | 远程协助与确认 |
| v2 | `room.control_mode` / `room.members` | server→all | 多观看者与控制权移交 |
| v2 | `display.list` / `display.info` / `display.select` | 双向 | 多显示器 |
| v2 | `clipboard.sync` | 双向 | 双向剪贴板 |
| v2 | `file.list.req` / `file.list.res` / `file.offer` / `file.accept` / `file.complete` / `file.cancel` / `file.error` | 双向 | 分片可续传文件 |
| v2 | `pty.open` / `pty.opened` / `pty.data` / `pty.resize` / `pty.close` | 双向 | 远程终端 |
| v2 | `media.feedback` | controller→agent | ABR 反馈 |
| v2 | `gamepad.state` / `input.shortcut` | controller→agent | 扩展输入 |

`ErrorCodes` 新增：`NOT_SUPPORTED`、`RATE_LIMITED`、`CONFIRM_TIMEOUT`、
`PERMISSION_DENIED`。

---

## 4. 会话编排（房间 / 多人 / 远程协助）

- 一个 `roomId` 内：**1 个 active controller + N 个 viewer**。
- `room.members` 全量推送（成员增删即推送），`controllerId` 标明当前控制者。
- `room.control_mode {mode:"control"|"view"}` 用于移交：新控制者拿到 `control`，
  旧控制者降为 `view`（其输入被 agent 侧拒绝，等同 `view_only`）。
- 兼容性：单 controller 场景下 `controllerId` 即该 controller，行为与 v1 完全一致。
- Guest 协助：被控端 `guest.create` 生成 6 位码 + 临时 token（`expiresAt`）→
  协助方凭码加入 → `room.confirm.request` → 被控端 `room.confirm.reply`；
  拒绝或超时回 `CONFIRM_TIMEOUT` / `PERMISSION_DENIED`，房间不建立。

---


## 5. 文件传输与远程终端（能力总览）

| 能力 | 消息 | 关键语义 |
| --- | --- | --- |
| 多显示器 | `display.list` / `display.info` / `display.select` | `select.index = -1` 为全部拼接；切换后强制 KEYFRAME |
| 双向剪贴板 | `clipboard.sync` | `seq` 去重 + 回声抑制；> 256 KiB 由 UI 分片 |
| 分片文件传输 | `file.list.req` / `file.list.res` / `file.offer` / `file.accept` / `file.complete` / `file.cancel` / `file.error` | 分片 + `offset` 续传 + SHA-256 校验；路径白名单拒绝 `..` |
| 远程终端 | `pty.open` / `pty.opened` / `pty.data` / `pty.resize` / `pty.close` | 载荷 base64；一房间可多 `ptyId`；无 `node-pty` 退化为管道 |

### 5.1 文件分片格式（YRM1，type=6）

头部 `Width` = transferIdHash（FNV-1a of transferId），`Height` = 本块最大字节数。载荷：

```
u32   offHi            // 文件内偏移高 32 位
u32   offLo            // 文件内偏移低 32 位
u16   flags            // bit0 = last chunk, bit1 = sha256 present
[bytes sha256]         // 仅当 bit1：整文件 SHA-256（32 B）
bytes data
```

- 偏移为 64 位，支持 > 4 GiB 文件；`file.accept {offset}` 支持断点续传。
- `file.complete` 携带整文件 SHA-256，接收端比对后显示「已校验」徽章。
- `file.list.req` 的 `path` 必须通过白名单校验，拒绝 `..` 穿越与绝对路径逃逸。

## 6. 自适应码率（ABR）

```
agent ──(frames)──► server ──► controller
   ▲                                │
   └──────── media.feedback ◄──────┘
        {rttMs, lossRate, decodeMs, fps, targetFps?, targetBitrateKbps?}
```

controller 每 ~500ms 发一次 `media.feedback`（HUD 同时可视化）。agent 侧策略：

| 观测 | 动作 |
| --- | --- |
| `rttMs` > 120 且 `lossRate` > 2% | 降一档：`master→uhd→hd→saver` |
| `decodeMs` > 12ms | 提高 tile 压缩率（强制 `codec=1`），必要时降 scale |
| `fps` 连续 3 次低于目标 80% | 降 fps 档，优先保画面完整 |
| 带宽富余（`fps` 达标且 `rttMs` < 40） | 逐档回升，30s 内回到用户上限 |
| 用户手动设定档位 | 锁定，ABR 只在档位内微调 scale/fps |

`自动`（`auto`）不预设 fps/scale，以 `master` 为上限、`saver` 为下限做闭环。

---

## 7. 画质档位

| id | label | fps | scale | 说明 |
| --- | --- | --- | --- | --- |
| `auto` | 自动 | 闭环 | 闭环 | ABR 自适应 |
| `saver` | 极致省流 | 5 | 0.5 | 弱网兜底 |
| `hd` | 高清 | 10 | 0.75 | |
| `uhd` | 超清 | 15 | 1 | |
| `master` | 原画 | 24 | 1 | `auto` 的上限 |

档位命名对齐 UU 客户端 dex 字符串（`极致省流`/`高清`/`超清`/`原画`，产品端另有
`自动`/`自定义`）。

---

## 8. 与主流远控的对比矩阵

> 定性结论来自公开资料与本项目实现口径；✓ = 已实现，△ = 部分/规划，✗ = 无。
> 数值列为**设计目标**，由 `scripts/benchmark.ts` 与 `scripts/v2-e2e.ts` 验证。

| 能力 | YoYoRemote v2 | UU Remote 4.50 | RustDesk | Sunshine/Moonlight | noVNC | MeshCentral |
| --- | --- | --- | --- | --- | --- | --- |
| 拓扑 | Agent ⇄ Server ⇄ Controller，P2P 优先 | 同（QUIC/中转双模） | P2P + 中继 | 直连为主 | 浏览器 ⇄ WebGateway | 浏览器 ⇄ Agent |
| 控制面 | WS JSON（自研，字段只增） | socket.io EIO=4 | 自研 TCP | HTTP/WS | WebSockets | WS + REST |
| 媒体编码 | RGBA / tile-diff / JPEG / H.264 / Opus | 私有 + H.264/AV1 | VP9/AV1/H.264 | H.264/HEVC/AV1 | Tight/JPEG/ZRLE | 有限 |
| 脏矩形增量 | **64×64 tile + deflate（v2 核心）** | 有（私有） | 有（脏矩形 + VP9） | 全帧为主 | 有（RRE/Tight） | 弱 |
| 静态场景带宽 | 目标 ≤ 15% of raw RGBA | 未公开 | 低 | 中 | 中 | 中 |
| 输入延迟 | 目标 < 80ms（LAN < 40ms） | 低（商业优化） | 中 | **最低** | 高 | 高 |
| P2P 打洞 | ✓（ICE/STUN + WS 信令） | ✓ | ✓ | 部分 | ✗ | ✗ |
| 中转兜底 | ✓（零中断切换） | ✓（安全中转） | ✓ | 有限 | ✗ | ✓ |
| E2E 加密 | **✓ ECDH P-256 + AES-256-GCM，服务器零知识** | TLS（未公开 E2E） | ✓（可选） | TLS | ✗（仅 TLS） | ✗（仅 TLS） |
| 多显示器 | ✓ `display.list/select` | ✓ | ✓ | ✓（虚拟显示） | ✗ | 有限 |
| 虚拟显示器 | 规划（IddDriver 等价） | ✓ | ✓ | ✓ | ✗ | ✗ |
| 剪贴板双向 | ✓ `clipboard.sync` | ✓ | ✓ | ✓（文本） | ✗ | 有限 |
| 文件传输 | ✓ 分片续传 + SHA-256 | ✓（aria2c） | ✓ | ✗ | ✗ | ✓ |
| 远程终端 | ✓ `pty.*` | ✓（ConPTY） | ✓ | ✗ | ✗ | ✓ |
| 受邀远程协助 | ✓ 6 位码 + 确认流 | ✓ | ✓ | ✗ | ✗ | ✓ |
| 多观看者 | ✓ 1 控制 + N 观看 + 移交 | ✓ | 有限 | ✗ | ✗ | ✓ |
| 手柄/键位映射 | 规划（ViGEmBus 等价）+ `gamepad.state` | ✓ | ✗ | ✓ | ✗ | ✗ |
| 自托管/开源 | **✓ 全栈 TS** | ✗ 闭源云 | ✓ | ✓ | ✓ | ✓ |
| 浏览器零安装 | **✓ 无打包器，服务端直出 ES modules** | ✗ 需客户端 | ✓ Web | ✗ | ✓ | ✓ |

**差异化主张（超越点）**

1. **零知识 E2EE 是默认而非可选**：主流方案普遍只有 TLS，RustDesk 的端到端加密需
   手动开启；v2 在 `E2EE_WRAPPED` 上强制，服务器无法解密。
2. **P2P/中转零中断切换**：双通道同 `Seq` 并发 + 解码端去重，切换不花屏、不断控。
3. **脏矩形 tile 协议公开可测**：RustDesk/Sunshine 的增量策略不对外暴露，v2 的
   tile 布局写进协议文档，第三方可实现解析器与 dissector。
4. **无构建前端**：浏览器直接跑 vanilla ES modules，无打包产物，审计面极小。
5. **协议可演进**：控制面字段只增不改 + `v=1` 恒定，避免版本协商握手复杂度。

**已知取舍（如实声明）**

- UU 远程为闭源商业软件，其私有报文编码/加密/服务端未公开，也无法在本环境抓包
  验证；本仓库报文格式为**自研等价方案**，以编解码器 + 测试验证（REA 第 6 步）。
- H.264/AV1 硬编解码在 v2 中为**预留类型**（`VIDEO_H264=4`），当前实现走
  tile-diff/JPEG；接入真实桌面时替换 `capture.ts` 后端即可，协议不变。
- P2P 打洞依赖 STUN/TURN 可达性，纯对称 NAT 下仍会回落中转。

---

## 9. 实现落点（模块映射）

| 层 | 位置 | v2 职责 |
| --- | --- | --- |
| 协议 | `packages/protocol/src/frame.ts` | YRM1 头、`encodeMediaFrame`/`decodeMediaFrame`、tile-diff、file-chunk、E2EE 载荷 |
| 协议 | `packages/protocol/src/types.ts` | 控制面判别联合、`Quality`（含 `auto`）、类型守卫 |
| 服务端 | `packages/server/src/hub.ts` | 房间配对、媒体扇出、背压丢弃、v2 消息扁平中转 |
| 服务端 | `packages/server/src/rooms.ts` | 多 controller、控制权移交、成员表 |
| 服务端 | `packages/server/src/store.ts` | 用户/设备/邀请码/审计日志持久化（`YOYO_DATA_DIR`） |
| 被控端 | `packages/agent/src/capture.ts` | 采集 + 64×64 脏矩形编码 |
| 被控端 | `packages/agent/src/input.ts` | 输入注入、`gamepad.state`、`input.shortcut` |
| 控制端 | `apps/controller/decoder.js` | RGBA / TILE_DIFF / JPEG / H.264 / E2EE 解码 |
| 控制端 | `apps/controller/rtc.js` | WebRTC 信令、DataChannel、兜底切换、传输徽章 |
| 验证 | `scripts/e2e.ts`、`scripts/v2-e2e.ts`、`scripts/benchmark.ts` | 协议/集成/性能 |

---

## 10. 冻结清单（变更需评审）

1. YRM1 头 32 字节布局与 `PROTOCOL_VERSION = 1`。
2. `FrameType` 取值 1..7 与各自 payload 布局（§2.3、§2.4）。
3. `Width`/`Height` 的按类型语义（§2.3）。
4. 控制平面消息字段名与方向（§3.1 表）。
5. `Quality` 枚举 `auto|saver|hd|uhd|master` 与 `QUALITY_PRESETS` 键序。
6. E2EE 握手消息（`e2ee.hello` / `e2ee.ack`）与密钥派生串。
7. 背压与丢弃策略：仅丢非 KEYFRAME 视频帧（§3.3）。