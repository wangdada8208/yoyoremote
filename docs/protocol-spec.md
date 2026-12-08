# YoYoRemote Protocol（YRP）完整开放规范（v1–v6 兼容扩展版）

> 依据 `reverse-engineer-anything`（REA）协议规范工作流编写，所有常量、字节偏移、方向白名单均与 [`packages/protocol/src/frame.ts`](../packages/protocol/src/frame.ts)、[`packages/protocol/src/types.ts`](../packages/protocol/src/types.ts) 和 [`packages/protocol/src/v6-types.ts`](../packages/protocol/src/v6-types.ts) 保持字节级一致。
> **向后兼容铁律**：线协议版本 `PROTOCOL_VERSION` 恒为 `1`，`YRM1` 固定头恒为 **32 字节大端**，所有 v2–v6 能力均通过增量 `FrameType` 与扁平控制消息扩展实现。

---

## 1. 架构与双平面传输

YoYoRemote 采用 `控制端 (Controller) ⇄ 中转/信令服务器 (Hub) ⇄ 被控端 (Agent)` 三方房间制拓扑，WebRTC P2P DataChannel 优先，WebSocket 中转零感知热备：

| 层 | 协议 / 端点 | 说明 |
| --- | --- | --- |
| 控制平面 | WebSocket 文本帧（UTF-8 JSON） | `/ws/agent`、`/ws/controller`，每条消息必含 `{ "v": 1, "type": "..." }` |
| 媒体与数据平面 | WebSocket / DataChannel 二进制帧 | 32 字节 `YRM1` 固定头 + 载荷，承载视频/音频/文件分片/E2EE/TCP 隧道 |
| REST API | HTTP/1.1 JSON（`Bearer <token>`） | 设备目录/分组/偏好/WoL/访客协助/云键位/编解码策略/测速/扫码登录/审计/Prometheus |
| 零知识安全边界 | `E2EE_WRAPPED`（`type = 7`） | 服务器仅见外层 32B 路由头，内层完整 `YRM1` 帧由客户端与被控端端到端 AES-256-GCM 加密 |

---

## 2. 二进制媒体平面：`YRM1` 32 字节固定头

所有多字节整型均为 **网络字节序（Big-Endian）**：

| 偏移 | 长度 | 类型 | 字段 | 说明 |
| --- | --- | --- | --- | --- |
| `0` | 4 B | ASCII | `magic` | 固定 `"YRM1"`（`0x59524D31`） |
| `4` | 1 B | `u8` | `version` | 恒为 `1` |
| `5` | 1 B | `u8` | `type` | 帧类型 `FrameType`（`1..8`，见 §2.1） |
| `6` | 2 B | `u16` | `flags` | 位标志 `FrameFlags`（见 §2.2） |
| `8` | 4 B | `u32` | `seq` | 递增帧序号 |
| `12` | 4 B | `u32` | `timestampMs` | 毫秒时间戳（`mod 2^32`） |
| `16` | 4 B | `u32` | `roomIdHash` | `roomId` 的 32 位 FNV-1a 哈希 |
| `20` | 4 B | `u32` | `width` | 视频宽度 / 音频声道数 / `transferIdHash` / `tunnelIdHash` |
| `24` | 4 B | `u32` | `height` | 视频高度 / 音频采样率 Hz / `chunkSizeMax` / `0` |
| `28` | 4 B | `u32` | `payloadLen` | 紧随头部的载荷字节数 |
| `32` | `payloadLen` | `bytes` | `payload` | 帧载荷 |

### 2.1 `FrameType` 全量定义（1..8）

| 值 | 名称 | 载荷格式 | 中转背压丢帧策略 |
| --- | --- | --- | --- |
| `1` | `VIDEO_RGBA` | 原始 RGBA8888 像素（`width * height * 4`） | 非关键帧可丢 |
| `2` | `VIDEO_TILE_DIFF` | 64×64 脏矩形差量帧：`[u16 tileCount]` 后接 `tileCount` 个 13 字节头 `[x:u16][y:u16][w:u16][h:u16][codec:u8(0=raw\|1=deflate-raw)][dataLen:u32]` + 块数据 | 非关键帧可丢 |
| `3` | `VIDEO_JPEG` | 完整 JPEG 二进制字节流（`FFD8..FFD9`） | 非关键帧可丢 |
| `4` | `VIDEO_H264` | Annex-B 访问单元（`00 00 00 01` SPS/PPS/IDR/SLICE，对接 ffmpeg libx264/NVENC/VAAPI 与浏览器 WebCodecs `VideoDecoder`） | 非关键帧可丢 |
| `5` | `AUDIO_OPUS` | `width=channels`、`height=sampleRateHz`、载荷为单包 Opus 数据（≤1276 B） | **永不丢弃** |
| `6` | `FILE_CHUNK` | `width=transferIdHash`、`height=chunkSizeMax`、载荷 `[offHi:u32][offLo:u32][flags:u16][sha256?:32B][data]`（支持 >4 GiB 大文件，`bit0=LAST`，`bit1=SHA256`） | **永不丢弃** |
| `7` | `E2EE_WRAPPED` | `[ver=1:u8][ivLen:u16][iv][tagLen:u16][tag][ciphertext]`，明文为完整内层 `YRM1` 帧 | **永不丢弃** |
| `8` | `TUNNEL_DATA` | `width=tunnelIdHash`、`height=0`、载荷 `[seq:u32][flags:u8(bit0=FIN)][data]`（双向内置 TCP 端口转发隧道） | **永不丢弃** |

### 2.2 `FrameFlags` 位定义

- `bit 0 (0x0001)`：`KEYFRAME`（关键帧，中转永不丢弃）
- `bit 1 (0x0002)`：`LOW_LATENCY`（低延迟优先帧）
- `bit 2 (0x0004)`：`COMPRESSED`（载荷含 deflate-raw 压缩块）
- `bit 3 (0x0008)`：`ENCRYPTED`（端到端加密封装）

### 2.3 零知识 E2EE 密码学规范

1. 密钥交换：控制端生成 P-256 临时密钥对，发送 `e2ee.hello { roomId, sessionId, pubKey }`（SPKI DER Base64）；被控端回复 `e2ee.ack { roomId, sessionId, pubKey }`。
2. 密钥派生：`aesKey = SHA-256(ECDH(priv, peerPub) || UTF8("yoyoremote-e2ee-v1"))`（256-bit）。
3. 加密封装：使用随机 12 字节 IV + **AES-256-GCM**（16 字节认证标签）加密完整内层 `YRM1` 帧，封装入 `E2EE_WRAPPED`。任何 1-bit 密文/标签/IV 篡改均被认证解密严格拒绝。

---

## 3. 控制平面消息全表（扁平 `v: 1` JSON）

### 3.1 v1 核心会话与输入消息

| 方向 | `type` | 关键字段 |
| --- | --- | --- |
| Agent → Server | `hello`, `heartbeat`, `room.ready`, `room.ended`, `input.ack`, `stats`, `room.command.ack` | 认证、房间就绪/结束、输入回执、统计、指令回执 |
| Server → Agent | `auth.ok`, `auth.fail`, `room.request`, `room.cancel`, `room.end`, `room.ended`, `room.quality.set`, `room.command.set`, `input` | 鉴权、房间编排、画质、工具栏指令（`view_only/mute/mic/privacy_screen/lock/channel/power`）、输入注入 |
| Controller → Server | `login`, `devices.list`, `room.join`, `room.quality`, `room.command`, `input`, `room.end` | 登录、设备列表、按 `deviceId`/`code` 入房、操作 |
| Server → Controller | `auth.ok`, `auth.fail`, `devices`, `device.status`, `room.joined`, `room.ended`, `input.ack`, `stats`, `room.command.ack`, `error` | 其中 `room.ended` 在 v4 起附带规范化分级 `disconnectCode`（8 种枚举） |

### 3.2 v2–v4 扩展控制消息与方向白名单

| 功能域 | `type` | 允许方向 |
| --- | --- | --- |
| WebRTC P2P 信令 | `rtc.offer`, `rtc.answer`, `rtc.ice`, `rtc.state` | 双向（按 `roomId` 扁平转发） |
| 零知识 E2EE | `e2ee.hello` (C→A), `e2ee.ack` (A→C) | 严格定向 |
| 访客协助与多人同房 | `guest.create`, `guest.created`, `guest.join`, `room.confirm.request`, `room.confirm.reply`, `room.control_mode`, `room.members` | 房间级广播 / 确认流 |
| 多显示器 | `display.list` (C→A), `display.select` (C→A), `display.info` (A→C) | 仅主控可切换 |
| 双向剪贴板 | `clipboard.sync` | 双向（带防回声哈希） |
| 沙箱文件传输 | `file.list.req`, `file.list.res`, `file.offer`, `file.accept`, `file.complete`, `file.cancel`, `file.error` | 仅主控可发起变更 |
| 持久化 PTY 终端复用 | `pty.open`, `pty.opened`, `pty.data`, `pty.resize`, `pty.close`, `pty.detach`, `pty.attach`, `pty.list`, `pty.sessions` | 断连自动 `detach` 保活 + 64 KiB 回卷重放 |
| ABR & QoS 根因诊断 | `media.feedback` (C→A), `qos.report` (A→C) | 6 类 `delayReason`：`healthy / high_rtt / encoder_slow / decoder_slow / packet_loss / relay_congested` |
| 能力协商与编解码切换 | `capabilities.report` (A→C), `codec.select` (C→A) | 35+ 项受控能力表 + `policyDecision` + 实时切换 `tile/h264/rgba` 与自定义 FPS/码率 |
| 内置 TCP 端口转发隧道 | `tunnel.open` (C→A), `tunnel.opened` (A→C), `tunnel.close` (双向), `tunnel.error` (A→C) | 默认仅允许回环目标（`--allow-lan-tunnel` 可开放局域网） |
| 音频流配置 | `audio.config` (双向) | 开启/关闭 `AUDIO_OPUS` 音频通道 |
| 键位与游戏外设 | `keymap.sync` (双向), `gamepad.state` (C→A), `input.shortcut` (C→A) | 键鼠坐标/手柄映射同步 |

### 3.3 v5–v6 UU 4.50 1:1 扩展控制消息（17 项，`packages/protocol/src/v6-types.ts`）

| 功能域 | `type` | 方向与安全门控 |
| --- | --- | --- |
| 实时/延迟批注白板 | `annotate.stroke`, `annotate.clear`, `annotate.mode` | 房间内多观众实时扇出（`clear`/`mode` 需主控权） |
| 超级屏虚拟显示器 | `display.virtual` (C→A), `display.virtual.state` (A→C) | `1080p60`/`1440p120`/`4k60`/自定义 + 物理屏 DPMS 开关 |
| 自定义隐私屏保与静音 | `privacy.config` (C→A) | 自定义护盾文案/壁纸 + 被控端静音与断连自动恢复 |
| 文件暂停与断点续传 | `file.pause` (C→A), `file.resume` (C→A), `file.status` (A→C) | 精确字节偏移暂停/恢复 + 进度百分比回报 |
| 图片剪贴板同步 | `clipboard.image` (双向) | `image/png` / `image/jpeg` / `image/webp` + SHA-256 防回声 |
| 会话录制与审计 | `record.control` (C→A), `record.status` (A→C) | 实时 `.yrmrec` 帧级录制 + 整文件 SHA-256 清单 |
| 触控手势与输入模式 | `input.touch` (C→A), `input.mode` (双向) | `tap`/`double_tap`/`long_press`/`pinch`/`two_finger_scroll`/`rotate` + 旋转角/自然滚轮/平板模式/智能鼠标 |
| 开机密码解锁与电源取消 | `host.unlock` (C→A), `host.unlock.ack` (A→C), `power.cancel` (C→A) | `scrypt` 哈希校验（5 次错误锁定 60s）+ 取消定时关机（`已取消定时关机`） |

---

## 4. UU 对齐 REST API 参考

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /api/health` | 无 | 服务健康状态与版本号（`0.6.0`） |
| `GET /api/metrics[?format=prometheus]` | 无 | 实时会话/中转/隧道/限流指标（JSON 或 Prometheus 0.0.4 文本） |
| `POST /api/register` / `POST /api/login` | 无（限流） | 账号注册/登录，签发 7 天 Bearer Token；暴力爆破触发 HTTP `429` + `Retry-After` |
| `GET /api/v1/device/list` | Bearer | 我的设备列表（含备注、标签、MAC、在线状态、6 位配对码） |
| `GET/PATCH /api/v1/device/:id/detail` | Bearer | 读取/持久化设备备注、标签、MAC 地址 |
| `GET/PATCH /api/v1/device/:id/preferences` | Bearer | 持久化设备偏好（`disconnectLock`、`autoUnlock`、`privacyEnhanced`、`defaultQuality`、`defaultCodec`、`customFps`、`customBitrateKbps`） |
| `POST /api/v1/device/:id/wol` | Bearer | 发送真实 102 字节 UDP Wake-on-LAN 魔术包 |
| `GET /api/v1/device/groups[/of/my]` · `POST/PATCH/DELETE /api/v1/device/groups[/:id]` | Bearer | 设备分组 CRUD 持久化 |
| `POST /api/v1/guest/create` · `GET /api/v1/guest/:code` | Bearer / 无 | 生成/查询 6 位访客协助码 |
| `GET /api/v1/keymapping/list` · `POST /api/v1/keymapping/add` · `DELETE /api/v1/keymapping/:id` | Bearer | 云端键位映射方案 CRUD |
| `GET /api/v1/codec-policy` · `POST /api/v1/codec-policy/evaluate` | 无 | 声明式三元组硬件/驱动编解码策略查询与实时求值（对标 `streamer-config.json`） |
| `GET /api/v1/echo_server` · `POST /api/v1/network/speed` | 无 | 多节点 `RelayPool` 选路探测 + 真实上传带宽测速 |
| `POST /api/v1/qrcode/gen/login` · `GET /api/v1/qrcode/login/status?ticket=...` · `POST /api/v1/qrcode/login/action` | 无 / Bearer | 三段式扫码登录票据流 |
| `GET/PATCH /api/devices/:id/policy` | Bearer | 读取/更新 UU 会话策略（`allowRemoteControl` / `allowTakeover` / `requireUnlockPin`）与定时电源任务 |
| `POST /api/devices/:id/unlock-pin` | Bearer | 设置被控端解锁密码（服务端仅存 `scrypt` 哈希与随机盐，绝不存明文） |
| `POST/DELETE /api/devices/:id/power/schedule` | Bearer | 创建或取消设备定时电源任务（`已取消定时关机`） |
| `GET /api/v1/audit/logs` | Bearer | 持久化会话、登录、WoL、访客、接管、解锁与断连锁屏审计日志 |

---

## 5. 第三方抓包与 Dissector 指南

仓库内置开箱即用的 Wireshark 级二进制解析器 [`scripts/yrp-dissector.ts`](../scripts/yrp-dissector.ts)，支持全部 8 种 `FrameType` 的字段与载荷剖析（含 H.264 Annex-B NAL 拆解与脏矩形块统计）：

```bash
# 解析单个十六进制帧（人类可读输出或 --json）
npm run dissect -- --hex 59524d3101040003... --json

# 解析二进制帧文件
npm run dissect -- --file ./sample.yrm
```

会话录制文件 `.yrmrec`（[`packages/agent/src/recorder.ts`](../packages/agent/src/recorder.ts)）采用 20 字节 `"YREC"` 头 + `[offsetMs:u32][frameLen:u32][YRM1 frame]` 顺序记录，每一条记录均直接兼容 `yrp-dissector` 解析与整文件 SHA-256 防篡改校验。
