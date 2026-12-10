# YoYoRemote Protocol（YRP）完整开放规范（v1–v8 兼容扩展版）

> 依据 `reverse-engineer-anything`（REA）协议规范工作流编写，所有常量、字节偏移、方向白名单均与 [`packages/protocol/src/frame.ts`](../packages/protocol/src/frame.ts)、[`packages/protocol/src/types.ts`](../packages/protocol/src/types.ts)、[`packages/protocol/src/v6-types.ts`](../packages/protocol/src/v6-types.ts)、[`packages/protocol/src/v7-types.ts`](../packages/protocol/src/v7-types.ts) 与 [`packages/protocol/src/v8-types.ts`](../packages/protocol/src/v8-types.ts) 保持字节级一致。v8 架构层面的证据锚见 [`re-deep-audit-v8.md`](re-deep-audit-v8.md)（84 个 REA `evidence_id`，横跨 29 个 UU 4.50 二进制/工件）。
> **向后兼容铁律**：线协议版本 `PROTOCOL_VERSION` 恒为 `1`，`YRM1` 固定头恒为 **32 字节大端**，所有 v2–v8 能力均通过增量 `FrameType`（当前 `1..13`）与扁平控制消息（每条必含 `{ "v": 1, "type": "..." }`）扩展实现；v1 peer 忽略未知 `type` 值与未知帧型即可无损降级。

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
| `5` | 1 B | `u8` | `type` | 帧类型 `FrameType`（`1..13`，见 §2.1 与 §6.1） |
| `6` | 2 B | `u16` | `flags` | 位标志 `FrameFlags`（见 §2.2） |
| `8` | 4 B | `u32` | `seq` | 递增帧序号 |
| `12` | 4 B | `u32` | `timestampMs` | 毫秒时间戳（`mod 2^32`） |
| `16` | 4 B | `u32` | `roomIdHash` | `roomId` 的 32 位 FNV-1a 哈希 |
| `20` | 4 B | `u32` | `width` | 视频宽度 / 音频声道数 / `transferIdHash` / `tunnelIdHash` |
| `24` | 4 B | `u32` | `height` | 视频高度 / 音频采样率 Hz / `chunkSizeMax` / `0` |
| `28` | 4 B | `u32` | `payloadLen` | 紧随头部的载荷字节数 |
| `32` | `payloadLen` | `bytes` | `payload` | 帧载荷 |

### 2.1 `FrameType` 全量定义（1..13）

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
| `9` | `VIDEO_H265` | 一条 H.265 NAL 单元 / 访问单元（Annex-B 或 AVCC），`width/height` 为画面尺寸；空载荷非法（编码时抛错、解码契约要求非空） | 非关键帧可丢 |
| `10` | `VIDEO_AV1` | 一个 AV1 时序单元（OBU 序列：sequence header / frame OBU 等），`width/height` 为画面尺寸；空载荷非法 | 非关键帧可丢 |
| `11` | `CURSOR_SHAPE` | 硬件光标形状：`width/height`=光标尺寸，载荷 `[shapeId:u32][hotX:u16][hotY:u16][format:u8][systemCursorId:u8][bytes]`（见 §6.1.3） | 可丢（新形状到达即取代旧形状） |
| `12` | `MEDIA_FEEDBACK` | 媒体反馈：`width=kind`（`1=NACK / 2=PLI / 3=FIR / 4=FEC_REPAIR`）、`height=extra`，载荷按 kind 分支（见 §6.1.4） | **永不丢弃**（反馈类帧） |
| `13` | `AUDIO_MIC_OPUS` | 控制器 → 被控端麦克风音频：`width=channels`（`1..8`）、`height=sampleRateHz`（仅 Opus 采样率 `8000/12000/16000/24000/48000`）、载荷为单包 Opus | **永不丢弃** |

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
| `GET /api/v1/audit/export?format=json\|csv` | Bearer（`auditor` 只读角色可达） | v8 哈希链审计导出：`json` 为含链校验元数据的条目数组，`csv` 为扁平列导出；导出仍受 CIDR/geo/设备信任策略门控（见 §6.6） |

> v8 的其余新增面（`assist.*` 访客协助、`fs.*` 文件、`pty.window/pane/layout` 终端复用、`app.*`/`fleet.*` RemoteApp 与舰队、`proc.*` 进程管理、`media.codec/nack/pli/fec` 协商）全部走 §3 的扁平控制平面与上行 REST，**不新增端口、不新增线协议版本**；完整消息目录见 §6.2–§6.5。
>
> **v11 新增 REST 面**（§9.8）：`GET /api/health` 增 `v11: true`（v1–v10 字段全保留）；`GET /api/v1/v11/capabilities` 公开 23 项天花板能力矩阵；`POST /api/v1/devices/:id/wol`（复数路由，与既有单数 `POST /api/v1/device/:id/wol` 并存）校验 MAC 后排队真实魔术包。

---

## 5. 第三方抓包与 Dissector 指南

仓库内置开箱即用的 Wireshark 级二进制解析器 [`scripts/yrp-dissector.ts`](../scripts/yrp-dissector.ts)，支持全部 13 种 `FrameType` 的字段与载荷剖析（含 H.264/H.265 Annex-B NAL 拆解、AV1 OBU 检视、脏矩形块统计与 §6 的 v8 帧型全剖析）：

```bash
# 解析单个十六进制帧（人类可读输出或 --json）
npm run dissect -- --hex 59524d3101040003... --json

# 解析二进制帧文件
npm run dissect -- --file ./sample.yrm
```

会话录制文件 `.yrmrec`（[`packages/agent/src/recorder.ts`](../packages/agent/src/recorder.ts)）采用 20 字节 `"YREC"` 头 + `[offsetMs:u32][frameLen:u32][YRM1 frame]` 顺序记录，每一条记录均直接兼容 `yrp-dissector` 解析与整文件 SHA-256 防篡改校验。

---

## 6. YRP v7 & v8 规范（加性扩展，v1–v6 字节不变）

本节为追加规范：§1–§5 描述的 v1–v6 线协议、32 字节 `YRM1` 头与既有控制消息**全部保持不变**。v7（[`packages/protocol/src/v7-types.ts`](../packages/protocol/src/v7-types.ts)）与 v8（[`packages/protocol/src/v8-types.ts`](../packages/protocol/src/v8-types.ts)）只通过新增 `FrameType`（`9..13`）与新增扁平控制消息（`v7` 的 22 种 + `v8` 的 46 种）扩展能力。所有常量与字节布局均与 `frame.ts` / `v7-types.ts` / `v8-types.ts` 源码逐字段一致；运行时校验器分布在 `V7_VALIDATORS` / `V8_VALIDATORS` 派发表中，`isV7ControlMessage` / `isV8ControlMessage` 为总入口。

### 6.1 v8 二进制帧型（`FrameType 9..13`）完整字节布局

通用规则（与 v1–v6 一致）：固定头恒为 32 字节大端；`width`（偏移 `20`）与 `height`（偏移 `24`）按帧型承载类型专属语义；中转服务器对未知帧型只按头部 `seq/flags` 做背压丢弃决策，**永不解析载荷**。E2EE 会话内，任何帧型均可被包入 `E2EE_WRAPPED(type=7)` 的内层 `YRM1` 帧。

#### 6.1.1 `VIDEO_H265 = 9`（HEVC 视频）

- **头部**：`width`=画面宽（px），`height`=画面高（px），`flags.bit0 KEYFRAME` 标记含 VPS/SPS/PPS+IDR 的访问单元。
- **载荷**：一条 H.265 NAL 单元 / 访问单元（Annex-B 起始码 `00 00 00 01` 或 AVCC 长度前缀均可，解码端按协商 profile 处理）。编码器契约：`nalUnit` 必须非空（`encodeH265Frame` 空载荷抛错）。
- **编解码辅助**：`encodeH265Frame(H265FrameInput)` / `decodeH265Frame(frame)`；协商面见 §6.4 的 `media.codec.offer/answer`（`codec:"h265"`）与声明式 `codec-policy` 降级链（`disable_h265_codec` 正则黑名单、机型封顶、驱动年份熔断，见 `packages/protocol/src/codec-policy.json`）。
- **背压策略**：与 `VIDEO_H264` 一致——非关键帧中转可丢，关键帧（`KEYFRAME`）永不丢弃。

#### 6.1.2 `VIDEO_AV1 = 10`（AV1 视频）

- **头部**：`width`=画面宽（px），`height`=画面高（px），`flags.bit0 KEYFRAME` 标记含 sequence header 的关键时序单元。
- **载荷**：一个 AV1 时序单元（一个或多个 OBU：sequence header、frame OBU、metadata 等）。编码器契约：`obu` 必须非空（`encodeAv1Frame` 空载荷抛错）。
- **编解码辅助**：`encodeAv1Frame(Av1FrameInput)` / `decodeAv1Frame(frame)`；解码端经 WebCodecs `VideoDecoder`（`av01.*` codec string）或 ffmpeg 软解兜底，能力由控制器矩阵自检（`isConfigSupported`）决定，协商面见 §6.4。
- **背压策略**：非关键时序单元可丢；关键帧不可丢。

#### 6.1.3 `CURSOR_SHAPE = 11`（硬件光标形状）

- **头部**：`width`=光标宽（px），`height`=光标高（px）。
- **载荷**（10 字节前缀 + 数据，大端）：

  | 偏移 | 类型 | 字段 | 说明 |
  | --- | --- | --- | --- |
  | `0` | `u32` | `shapeId` | 形状字典 id（重复形状只发引用，控制器按 `shapeId` 缓存去重） |
  | `4` | `u16` | `hotX` | 热点 X（px，相对光标左上角） |
  | `6` | `u16` | `hotY` | 热点 Y（px） |
  | `8` | `u8` | `format` | `0=rgba`，`1=deflate-rgba`，`2=hidden`，`3=system`（`CursorFormat`） |
  | `9` | `u8` | `systemCursorId` | OS 系统光标 id（仅 `format=3` 时有意义） |
  | `10` | `bytes` | `data` | `format=0` 时恰为 `width*height*4` 字节 RGBA8888；`format=1` 时为 deflate-raw 流（膨胀后须恰为 `width*height*4`）；`format=2/3` 时必须为空 |

- **校验契约**（`encodeCursorShapeFrame` 抛错 / `decodeCursorShapeFrame` 返回 `null`）：`shapeId` 为 `u32`、`hotX/hotY` 为 `u16`、`systemCursorId` 为 `u8`；未知 `format`、RGBA 长度不符、deflate 流无效或膨胀长度不符、`hidden/system` 携带像素尾随字节，一律拒绝。
- **配套控制消息**：`cursor.shape.meta`（§6.3）把同一形状登记为控制面元数据，供无二进制通道的观察者与调度器使用；两者 `shapeId` 必须一致。
- **背压策略**：可丢弃——更新的形状到达即取代旧形状；`hidden` 帧（`format=2`）表达光标隐藏。

#### 6.1.4 `MEDIA_FEEDBACK = 12`（媒体反馈：NACK / PLI / FIR / XOR-FEC）

- **头部**：`width`=反馈种类 `kind`（`MediaFeedbackKind`：`1=NACK`、`2=PLI`、`3=FIR`、`4=FEC_REPAIR`），`height=extra`（种类专属附加值，如 PLI/FIR 的 picture id，缺省 `0`）。
- **载荷按种类分支**（大端）：

  | kind | 载荷布局 | 语义与约束 |
  | --- | --- | --- |
  | `1 NACK` | `[count:u16][seq:u32]×count` | 请求重传的缺失帧序号列表；`count` ∈ `1..1024`（`MEDIA_FEEDBACK_NACK_MAX`），载荷长度须恰为 `2+count*4` |
  | `2 PLI` | 空 | Picture Loss Indication：请求一张关键帧（`extra`=观察到丢包时的画面 id） |
  | `3 FIR` | 空 | Full Intra Request：强制完整关键帧恢复（`extra`=画面 id） |
  | `4 FEC_REPAIR` | `[baseSeq:u32][groupSize:u16][repairIdx:u16][parityBytes…]` | XOR-FEC 修复分组：`groupSize` ∈ `1..65535`（受保护源帧数），`repairIdx`=组内修复帧序号，`parityBytes` 非空（组内等长 XOR 校验块，前缀至少 1 字节） |

- **编解码辅助**：`encodeMediaFeedbackFrame(MediaFeedbackFrameInput)` / `decodeMediaFeedbackFrame(frame)`。未知 `kind`、NACK 计数越界/长度不符、PLI/FIR 非空载荷、FEC 前缀截断/`groupSize=0`/空校验块，一律拒绝（解码返回 `null`）。
- **与控制面的关系**：二进制反馈帧是低延迟主通道；`media.nack` / `media.pli` / `media.fec.config`（§6.4）是同语义的控制面镜像通道，供信令中转与无二进制通道时兜底。PLI/FIR 须经最小间隔节流（`v8-codec-fec.ts` 的 `RtxPacketRing` 准入器），禁止丢帧突发洪泛 IDR。
- **背压策略**：**永不丢弃**（与音频/文件同级）。

#### 6.1.5 `AUDIO_MIC_OPUS = 13`（控制器麦克风 → 被控端）

- **方向**：Controller → Agent（与 `AUDIO_OPUS=5` 的 Agent → Controller 系统音频方向互补，构成双向音频）。
- **头部**：`width=channels`（`1..8`），`height=sampleRateHz`（仅允许 Opus 采样率 `8000 / 12000 / 16000 / 24000 / 48000`）。
- **载荷**：单包 Opus 数据（`opusPacket` 必须非空）。无真实 Opus 编解码器注入时，agent 混音器按仓库既有合成约定接收 s16le PCM 字节，增益/VAD 数学仍端到端可观测（`v8-audio-edid-hw.ts` 的 `BidirectionalAudioMixer`）。
- **编解码辅助**：`encodeMicOpusFrame(MicOpusFrameInput)` / `decodeMicOpusFrame(frame)`；声道越界、非 Opus 采样率、空包即抛错。
- **配套控制消息**：`audio.mic.state`（采集开关/设备/声道/采样率宣告）与 `audio.mixer.set`（主增益/麦增益/静音/AEC/VAD 阈值，§6.3）。
- **背压策略**：**永不丢弃**。

### 6.2 v7 控制消息目录（22 种，`v7-types.ts`，加性）

v7 在 v6 之上补齐协作与自适应面，全部为 `{ "v": 1, "type": ... }` 扁平 JSON，校验器见 `V7_VALIDATORS`：

| 功能域 | `type` | 关键字段 / 语义 |
| --- | --- | --- |
| 触控笔输入 | `input.stylus` | `phase: hover\|down\|move\|up`、`x/y∈[0,1]`、`pressure∈[0,1]`、`tiltX/tiltY∈[-90,90]`、可选 `twist∈[0,359]`/`barrelButton`/`eraser`/`pointerId` |
| 手柄震动反馈 | `gamepad.rumble` | `padIndex∈[0,3]`、`strongMagnitude/weakMagnitude∈[0,1]`、`durationMs∈[0,10000]`、可选 `startDelayMs∈[0,5000]`（Agent → Controller） |
| 文件剪贴板 | `clipboard.files` | `direction: to_agent\|to_controller`、`action: copy\|cut`、`files[]`（含可选 `sha256`）、清单排序后 SHA-256 防回声摘要 |
| 剪贴板历史 | `clipboard.history.sync`、`clipboard.history.pin` | 多条目历史（`text\|image\|files`）同步与置顶（`pinned`）；每条含 `sha256` |
| 会话内聊天 | `chat.message`、`chat.ack`、`chat.typing` | `senderRole: controller\|agent\|guest\|system`、文本、附件引用、送达回执、输入中状态 |
| 中转节点调度 | `relay.nodes`、`relay.switch`、`relay.switch.ack` | 节点清单（RTT/负载/区域）、手动或自动故障切换（`reason: manual\|auto_failover\|lowest_rtt`） |
| 延迟根因诊断 | `diag.latency` | 7 类根因：`healthy / local_wifi / isp_congestion / relay_overload / host_cpu_encode / host_gpu_capture / client_decode`（附实测指标） |
| 自定义画质档位 | `quality.custom` | 7 档：`auto / saver / smooth / hd / uhd / master / esports144`，可选 `fps∈[5,144]`、`bitrateKbps∈[200,80000]`、`scale∈[0.25,1]`、`colorSpace: 420\|444`、`hdr`、`lowLatencyMode` |
| 主机能力协商 | `ability.query`、`ability.report` | 45 项 UU 对标能力表逐项上报：`level: native\|emulated\|fallback\|unsupported` + `reason`，含 `totalCount/supportedCount` |
| 多用户设备分享 | `share.grant`、`share.revoke`、`share.state` | 10 类细粒度权限（`view/mouse/keyboard/clipboard/file_transfer/audio/terminal/power/annotate/privacy`）授权、撤销与状态汇总（可选 `expiresAt`/`token`） |
| Agent 健康与远程更新 | `agent.health`、`agent.update.check`、`agent.update.apply`、`agent.update.status` | 静默健康遥测（CPU/内存/FPS/丢帧率/看门狗重启）；更新通道 `stable\|beta\|canary`、目标版本 + 64 位小写十六进制 SHA-256 校验、9 阶段状态机（`idle→checking→downloading→verifying→staging→restarting→verified`，异常 `rolled_back\|failed`） |

### 6.3 v8 控制消息目录（46 种，`v8-types.ts`，加性）

全部消息均为 `{ "v": 1, "type": "...", ... }`；每种类型在 `V8_VALIDATORS` 中有对应运行时校验器（字段类型、区间与枚举一律按源码）。下表按功能域分组，逐项列出 46 种 `type` 及其关键字段与约束。

#### 6.3.1 Guest Quick-Assist（6 种）—— 9 位设备码零账号协助

UUID 与 6 位访客码（v1–v6）保持并行；v8 新增**持久 9 位稳定设备码**平面（`V8_DEVICE_CODE_RE = /^[0-9]{9}$/`），与账号设备分享（`device-share`）并列不合并。验证策略双轴：`pinMode∈{none,temporary,custom}` × `controlMode∈{view,control,disabled}`，确认倒计时窗口 `confirmTimeoutSec∈[5,120]`，`maxGuests∈[1,16]`；自定义 PIN 为 4–12 位数字（`CUSTOM_PIN_RE`）。访客主体零账号：`/join` 浏览器深链与 `guest.join` 均不要求登录令牌。

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `assist.info` | A → C | `deviceId`、`deviceCode`（9 位）、`hostName`、`platform`、`pinMode`，可选 `controlMode`、`confirmTimeoutSec`、`confirmExpiresAt`、`expiresAt`、`maxGuests` |
| `assist.refresh` | A → C | `deviceId`、轮换后的 `deviceCode`、可选 `pinMode`/`controlMode`/`confirmTimeoutSec`/`expiresAt` |
| `assist.join` | C → A | `deviceCode`（9 位）、可选 `pin`（仅 custom 模式）、`guestId`、`guestName`、可选 `requestedMode`（宿主确认时可降级） |
| `assist.confirm` | A → C | `roomId`、`deviceId`、`guestId`、`approved`、`mode`（批准时实际授予模式）、可选 `countdownSec∈[0,120]`、`reason` |
| `assist.control_mode` | 双向 | `roomId`、`deviceId`、`guestId`、`mode`、可选 `previousMode`（模式切换以 `previousMode→mode` 审计） |
| `assist.cancel` | 双向 | `deviceId`，可选 `roomId`、`guestId`、`reason` |

#### 6.3.2 Dual-Pane Remote FS & Parallel Transfer（8 种）—— 双窗格文件管理器与并行传输

沙箱 + 防符号链接逃逸守卫自 v7 继承。`fs.list.res` 的 `entries` 上限 10000 条（`truncated`/`totalCount` 标记截断）；冲突策略四选一：`overwrite | skip | rename | resume`。

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `fs.list` | C → A | `roomId`、`path`、可选 `recursive` |
| `fs.list.res` | A → C | `roomId`、`path`、`entries[]`（`name/path/isDir/size` + 可选 `mtime/mode/mime`）、可选 `truncated`、`totalCount∈[0,10000000]` |
| `fs.mkdir` | C → A | `roomId`、`path`、可选 `recursive` |
| `fs.rename` | C → A | `roomId`、`from`、`to` |
| `fs.remove` | C → A | `roomId`、`path`、可选 `recursive` |
| `fs.stat` | C → A | `roomId`、`path` |
| `fs.op.res` | A → C | `roomId`、`op: mkdir\|rename\|remove\|stat`、`ok`、可选 `path`/`entry`/`error` |
| `file.transfer.config` | C → A | `roomId`、可选 `transferId`、`conflictPolicy`（必填）、可选 `maxBytesPerSec∈[0,2147483647]`（`0`=不限速，令牌桶）、`parallelStreams∈[1,16]`、`bitmapAck`（分块位图 ACK/选择性重传）、`chunkSize∈[1024,1048576]` |

二进制载荷仍走 `FILE_CHUNK(6)`：256 KiB 默认分块多流并行、逐块 CRC + 整文件 SHA-256 终验、检查点元数据 delta 续传（源文件变更守卫 `source_changed`）。aria2 **不**进入对等传输路径，仅可作为可选 HTTP 加速下载的独立决策。

#### 6.3.3 Multi-Pane Terminal Mux（7 种）—— tmux 级布局树

在 v2–v6 扁平 `pty.open/data/resize/...` 之上加性扩展真 PTY 布局树（node-pty 内核，属主校验、多客户端只读、warm pool、重启回放）：

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `pty.window.new` | C → A | `roomId`、`windowId`、可选 `shell`、`cols/rows∈[1,1000]`、`cwd` |
| `pty.window.close` | C → A | `roomId`、`windowId` |
| `pty.pane.split` | C → A | `roomId`、`windowId`、`paneId`、`direction: horizontal\|vertical`、可选 `ratio∈[0.05,0.95]` |
| `pty.pane.close` | C → A | `roomId`、`windowId`、`paneId` |
| `pty.pane.focus` | C → A | `roomId`、`windowId`、`paneId` |
| `pty.layout.sync` | A → C（双向亦可） | `roomId`、`windows[]`（`windowId`、`focusedPaneId`、`panes[]` 的 `paneId/cols/rows` 与可选 `x/y`）；`windows≤64`、`panes≤64` |
| `pty.capture` | C → A | `roomId`、`windowId`、`paneId`、可选 `format: text\|ansi`、`includeScrollback` |

#### 6.3.4 4-Mode Input & Hardware Cursor（2 种）

四种鼠标模式与移动端能力名对齐（UU 版本门控能力：`pad_touch`/`virtual_mouse` 1.1.0、`simulate_mouse` 3.1.37、`smart_mouse` 3.2.1），但整数映射与转移条件为 YoYo 自研语义（REA 未证实，见 `re-deep-audit-v8.md` §4.2）。

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `input.mouse_mode` | C → A | `roomId`、`mode: pad_touch\|virtual_mouse\|simulate_mouse\|smart_mouse`、可选 `sensitivity∈[0.1,5]`、`lock` |
| `cursor.shape.meta` | A → C | `roomId`、`shapeId∈[0,4294967295]`、`format: rgba\|deflate-rgba\|hidden\|system`、`width/height∈[0,4096]`、`hotX/hotY∈[0,65535]`、可选 `systemCursorId∈[0,255]`；与二进制 `CURSOR_SHAPE(11)` 的 `shapeId` 一一对应 |

#### 6.3.5 Bidirectional Mic / Audio Mixer（2 种）

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `audio.mic.state` | 双向 | `roomId`、`enabled`（必填布尔）、可选 `muted`、`deviceLabel`、`channels∈[1,8]`、`sampleRateHz`（仅 Opus 采样率集） |
| `audio.mixer.set` | C → A | `roomId`、可选 `masterGain∈[0,2]`、`micGain∈[0,2]`、`systemMute`、`micMute`、`aecEnabled`、`vadThreshold∈[0,1]`（能量 VAD + hangover 滞后平滑，远端麦说话时 ducking 系统回环） |

#### 6.3.6 Multi-Codec / NACK / PLI / XOR-FEC Negotiation（5 种）

编解码联合协商 `(codec × chroma × depth × HDR)` = 主机编码能力 × 控制器 WebCodecs 解码能力 × 声明式 `codec-policy` 三元组规则；每一次拒绝均留 reason 痕迹。v7 `tile_diff` 保留为降级末位。

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `media.codec.offer` | A → C | `roomId`、`codecs[]`（`1..32` 项：`codec∈{h264,h265,av1,vp9,jpeg,rgba,tile_diff}` + 可选 `width/height∈[1,16384]`、`fps∈[0,1000]`、`bitrateKbps∈[0,1000000]`、`profile/level`）、可选 `prefer`（须出现在 `codecs` 中）、`fec` |
| `media.codec.answer` | C → A | `roomId`、`codec` + 同上可选媒体参数 |
| `media.nack` | 双向 | `roomId`、`seqs[]`（`1..1024` 个 `u32` 缺失帧序号；与二进制 `MEDIA_FEEDBACK kind=1` 镜像） |
| `media.pli` | 双向 | `roomId`、可选 `seq`（观察到丢失的帧序号）、`reason`（与二进制 `kind=2/3` 镜像，FIR 以此通道表达） |
| `media.fec.config` | C → A | `roomId`、`enabled`（必填）、可选 `groupSize∈[1,65535]`、`repairRatio∈[0,1]`、`parityBytes∈[1,1048576]`、`maxRetransmits∈[0,255]`；FEC 受 headroom 门控，禁止自拥塞 |

#### 6.3.7 Seamless RemoteApp & Multi-Device Fleet Wall（8 种）

RemoteApp 域模型借 UU「扫描→钉选→启动→聚焦」行为形状、字段号与载荷自研（`v8-remoteapp-fleet.ts`：`deviceId+appId` 目录、图标、钉选、运行态、白名单同意门）。Fleet Wall 为 v8 原创超越项（UU 4.50 阴性：无多设备墙/广播/批量作业），`deviceIds` 上限 512，批量作业状态机 `queued→running→succeeded|failed|cancelled`，每腿幂等键 + 逐设备结果 + 重试账本。

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `app.catalog.query` | C → A | `deviceId`、可选 `query` |
| `app.catalog.report` | A → C | `deviceId`、`apps[]`（`≤5000`：`appId/name` 必填，`icon/path/pinned/running` 可选）、可选 `checkedAt` |
| `app.pin` | C → A | `deviceId`、`appId`、`pinned` |
| `app.launch` | C → A | `roomId`、`deviceId`、`appId`、可选 `args[]`（`≤256`）、`cwd` |
| `app.action` | C → A | `roomId`、`deviceId`、`appId`、`action`（不透明动作名，如 `focus`/`minimize`/`close_window`）、可选 `params` |
| `fleet.broadcast.input` | C → 多设备 | `fleetId`、`deviceIds[]`（`1..512`）、`input{kind, data?}` |
| `fleet.job.dispatch` | C → A（逐设备腿） | `fleetId`、`jobId`、`deviceId`、`jobType`、可选 `payload` 对象、`timeoutMs∈[1,86400000]` |
| `fleet.job.status` | A → C | `fleetId`、`jobId`、`deviceId`、`status: queued\|running\|succeeded\|failed\|cancelled`、可选 `progressPct∈[0,100]`/`message`、`timestamp`（必填） |

#### 6.3.8 Keymapping Studio v2（2 种）

可视化叠加编辑器（`KeymapStudioV8`）+ JSON 分享码 + 官方方案库订阅面。动作种类：`single_key`、`direction_swipehold`（`durationMs∈[0,60000]`）、`directional_mouse_scroll`（`delta∈[-1000,1000]`）、`macro_sequence`（`steps≤256`，每步 `{action, key?, delayMs?}`）、`radial_wheel`（`wheelSegments∈[2,32]`、`angleDeg∈[-360,360]`；径向轮盘为 v8 原创，UU 无证据，不冒充对标）。`bindings` 为 `1..256` 条 `{source, action}`。

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `keymap.profile.sync` | 双向 | `roomId`、`profileId`、`bindings[]`、可选 `name`、`version∈[0,2147483647]`（单调递增修订号） |
| `keymap.share.code` | 双向 | `roomId`、分享码 `code`、`profileId`、可选 `expiresAt` |

#### 6.3.9 Remote Task Manager（3 种）

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `proc.list.req` | C → A | `roomId`、可选 `filter`（名称子串过滤） |
| `proc.list.res` | A → C | `roomId`、`processes[]`（`≤4096`：`pid∈[0,4194304]`、`name` 必填，`ppid/cpuPct∈[0,100]/memMb/user` 可选）、可选 `truncated`、`timestamp`（必填） |
| `proc.kill` | C → A | `roomId`、`pid∈[1,4194304]`、可选 `signal: TERM\|KILL\|INT\|HUP`、`force`；特权通道 consent 门 + 审计，守护进程判定：拒绝 PID ≤ 1、自 PID、`yoyo-hostd/agent/healthd` PID 与受保护系统进程（`v8-host-daemon.ts` 的 `RemoteProcessManager`） |

#### 6.3.10 Zero-Trust HKDF Rekey & Watermark（3 种）

密钥生命周期补强（v8 核心超越项）：逐会话 HKDF rekey（`epoch` 严格递进）+ 认证 hello；动态水印载荷四元组（用户名·设备·会话短号·IP·时钟，10 秒漂移，`strict` 策略需 ack）。盐为 16–128 位、偶数长的十六进制随机盐（`isSaltHex`），`hkdfInfo≤256` 字符。

| `type` | 方向 | 关键字段 |
| --- | --- | --- |
| `e2ee.rekey` | A → C | `roomId`、`epoch∈[1,2147483647]`（严格递增）、`saltHex`、`hkdfInfo` |
| `e2ee.rekey.ack` | C → A | `roomId`、`epoch`、`ok`、可选 `message` |
| `security.watermark.config` | C → A | `roomId`、`enabled`、可选 `text`（`≤128` 字符）、`opacity∈[0,1]`、`density∈[0,1]`（稀疏→平铺）、`rotateDeg∈[-180,180]` |

Rekey 派生契约（`deriveEpochKey(prevKey, saltHex, hkdfInfo, len=32)`，`v8-zero-trust.ts`）：新 epoch 密钥 = HKDF-SHA256(prevKey, salt=盐字节, info=`"yoyo-e2ee-v8-rekey:{roomId}:{epoch}:{hkdfInfo}"`)；旧 epoch 密钥在 ack 完成宽限窗后销毁，未 ack 的 epoch 不得用于发送新帧。

### 6.4 `yoyo-cli` JSON 信封与退出码契约（0–8）

`yoyo-cli`（[`packages/cli/src/index.ts`](../packages/cli/src/index.ts)）是零依赖 TS 客户端：经 REST + `/ws/controller` 与服务端通信，**零守护进程依赖**（每次调用一次性连接，UU `uuyc-cli` 的命名管道 IPC 模型不进入 YoYo 线缆）。命令树镜像 UU 全树（`version/status/echo`、`device {list,info,wol,connect,disconnect,status}`、`assist {id,reset-code,set-code,status,join}`、`term/lterm` 等价面）并超越：`term exec -- <cmd>` 一次性无头执行、`file {ls,mkdir,rm}`、`tunnel {open,close,ls}`、`fleet {broadcast,job}`、`security {totp-setup,audit-export}`。密钥卫生：`--token-stdin` / `--code-stdin` / `$YOYO_TOKEN` / `$YOYO_SERVER`，密钥永不进 argv。REPLACE 历史遗留兼容别名 `-d`（`--device`）继续支持。

**JSON 信封契约**（`--json` 全局标志，每非交互动词必遵守，`version --json` 亦支持——UU 拒绝此组合）：

```json
{ "success": true,  "timestamp": "2026-12-10T04:30:00Z", "data": { "...": "..." } }
{ "success": false, "timestamp": "2026-12-10T04:30:00Z",
  "error": { "code": "unauthorized", "message": "...", "stage": "execute", "exitCode": 5 } }
```

- 恰一项出现：成功时仅 `data`，失败时仅 `error`；`timestamp` 为 UTC 秒精度 ISO（`%Y-%m-%dT%H:%M:%SZ`）。
- `error` 体固定形状：`{code, message, stage, exitCode, remoteCode?}`；`stage∈{parse, resolve_device, execute, connect, timeout}`。
- 交互接管终端的动词（`term new` / `term attach` 及其 `lterm` 等价面）拒绝 `--json` 并以退出码 `2` 报错（UU 平价行为）；其余动词（含 `term exec`）在 `--json` 下必走信封。
- 人类可读输出仍为默认（非 `--json` 时打印 `key: value` 行，错误走 stderr 前缀 `Error: `）。

**退出码契约 0–8**（YoYo 自研并公开文档化，填补 UU 数值码 **[UNKNOWN]** 空白；与 `packages/cli/src/client.ts` 的 `EXIT` 常量逐项一致）：

| 码 | 名称 | 语义 | 典型触发（`error.code`） |
| --- | --- | --- | --- |
| `0` | `OK` | 成功 | — |
| `1` | `GENERIC` | 通用执行失败（未归类） | `error` |
| `2` | `USAGE` | 用法/解析错误 | `usage`（未知动词/选项、缺参数、`--json` 冲突于交互动词、数值越界） |
| `3` | `NOT_RUNNING` | 服务端未运行/不可达 | `server_not_running`（连接失败、WebSocket 不可用、5xx 耗尽重试） |
| `4` | `TIMEOUT` | 等待响应超时 | `timeout`（请求 Abort 超时、连接超时、waitFor 超时） |
| `5` | `AUTH` | 未登录/需鉴权 | `unauthorized`（无 token、token 失效、HTTP 401） |
| `6` | `CODE` | 验证码/凭据失败 | `wrong_code`（设备码/PIN 错误、权限拒绝） |
| `7` | `REMOTE` | 远端线缆错误 | `remote_error`（远端 `file.error` / hub `error` 帧未归类时透传 `remoteCode`） |
| `8` | `NOT_FOUND` | 会话/条目不存在或名称冲突 | `not_found`（设备/房间 404、HTTP 409 冲突） |

脚本化约定：`5xx` 与网络错误仅对幂等 GET 自动重试（默认 2 次，可用 `--retries` 调整）；所有失败均映射到上表确定性码而非透传 HTTP 状态码。编程式调用：`runCli(argv, io)` 返回退出码且不抛已预期异常（`packages/cli/src/index.ts`）。

### 6.5 v8 零信任与发布卫生（线缆外契约）

以下为服务端/发布面契约（`packages/server/src/v8-zero-trust.ts`，`ZeroTrustEngine`），与 §6.3.10 的线缆消息配套：

- **TOTP 2FA（核心内含）**：RFC 6238 TOTP（默认 6 位 / 30 秒，可选 SHA-1/256/512）+ 一次性恢复码哈希存储 + 可吊销会话（`RevocableSessionStore`：哈希存储、可即时吊销、登录锁定）；窗口容忍与防重放由引擎常量统一。RustDesk 将 TOTP 置于 Pro 独占档，YoYo v8 全档位内含。
- **CIDR / geo / 设备信任策略引擎**（`CidrAllowlistEngine`）：`ipInCidr` 三信号（CIDR 网段 + 地理区域 + 设备信任级）合成为一条访问决策；`resolveClientIp`/`extractClientIp` 仅在来源命中 `trustedProxies` 时才信任转发头，修复 v7「限速 IP 可经 XFF 伪造」缺口（`ratelimit.ts`）。
- **哈希链签名审计**（`HashChainedAuditLog`）：每条审计条目携带 `prevHash`（前一条 SHA-256）与自身哈希，链断裂即 `verifyAuditEntries` 检出；`audit-checkpoint` 以 Ed25519 签名封段，`GET /api/v1/audit/export?format=json|csv` 导出，`auditor` 为只读角色。竞品普查无一家公开宣称密码学防篡改审计（见 `re-deep-audit-v8.md` §2）。
- **会话水印**：`WatermarkPolicyEngine` 动态斜纹（用户名·设备·会话短号·IP·时钟），`strict` 策略下客户端须 ack 后继续操作。
- **发布卫生门**：目标超越 UU 条款——`/FORCEINTEGRITY` 开启、PDB 路径剥离、安装树曝光审计 = 0（UU 4.50 现存 1 low PDB 路径泄漏且 `force_integrity=disabled`，见 `re-deep-audit-v8.md` §0.1b/§2）。
- **插件签名**（`packages/agent/src/v8-plugin-sdk.ts`）：声明式 `PluginManifest` + SHA-256 内容摘要 + 可选 Ed25519/HMAC-SHA256 签名，验证 **fail-closed**（无密钥配置或 `requireSignature` 无签名 = 硬错误）；权限沙箱（`session:read` 等声明式权限逐调用门控）+ 钩子错误隔离（达阈值自动隔离插件，宿主不崩）。对比 UU 桥的 `'*'` postMessage + `Math.random` ID，v8 桥明令弃用此类不安全模式。
- **主机监督者**（`v8-host-daemon.ts`）：`yoyo-hostd → yoyo-agent + yoyo-healthd` 三进程拓扑，重启退避 + 崩溃阈值冷却状态机，HMAC 签名回环健康 RPC（±30 s 重放窗、一次性 nonce、constant-time 比对），脱敏 Crashpad 式崩溃报告器，`SessionBroker` 审计化会话面（SAS 是否可用诚实上报，绝不伪造安全注意序列）。OS 内核驱动面（KMDF WaveRT 双端点音频卡、IddCx EDID/HDR、VHF HID、ViGEm 式手柄）为平台伴生层，v8 以用户态协议面 + Linux `uinput`/PipeWire 路径先行（见 `v8-audio-edid-hw.ts`：真实 128 B EDID 1.4 生成器、CVT-RB modeline、CTA-861 HDR 扩展块、apply/revert 安全回退状态机；USB/打印机为政策门控的纯绿地重定向，secure default-deny、大容量存储默认阻断）。

### 6.6 REA 证据锚与 [UNKNOWN] 边界（诚实声明）

v8 全部设计为 clean-room 原创实现：复刻**契约形状**（动词、状态机、字段名语汇、端点路径形状），永不复刻代码、密钥、VID/PID 或私有线缆字节。UU 侧 **[UNKNOWN]** 处（CLI 数值退出码、协助线缆载荷、IOCTL 码、EDID 字节、QUIC 通道角色、protobuf 字段号等）一律 YoYo 自定语义并在源码注释标明，不冒充对标；UU 阴性面（无 Fleet Wall、无 USB/打印机驱动、无障碍面缺失）则以 🚀 原创超越项单列。逐项证据（84 个完整 REA `evidence_id` + 1 个截断存档 ID，横跨 29 个 UU 二进制/工件）与剩余未知清单见 [`re-deep-audit-v8.md`](re-deep-audit-v8.md) §0/§4。

---

## 7. YRP v9 扩展（真 WebRTC P2P / 硬编硬解 / 弱网交织 FEC / 原生托盘，加性扩展，v1–v8 字节不变）

本节为追加规范：§1–§6 描述的 v1–v8 线协议、32 字节 `YRM1` 头与 **98 种 v1–v8 控制消息**全部保持不变（`PROTOCOL_VERSION` 恒为 `1`，v9 peer 忽略未知 `type` 即可无损降级到 v8）。v9（[`packages/protocol/src/v9-types.ts`](../packages/protocol/src/v9-types.ts)）只通过新增 **18 种扁平控制消息**（每条必含 `{ "v": 1, "type": "..." }`，运行时校验器分布在 `V9_VALIDATORS` 派发表中，`isV9ControlMessage` / `isV9MessageType` 为总入口）扩展能力，不新增 `FrameType`、不新增端口、不改任何既有字节布局。证据锚见 [`re-deep-audit-v9.md`](re-deep-audit-v9.md)（83 个完整 REA `evidence_id` + 1 个截断存档 ID，横跨 UU 4.50 Windows/Android 二进制；所有数值均为 v9 自研门控目标、非 UU 宣称）。

### 7.1 v9 控制消息目录（18 种，`v9-types.ts`，加性）

#### 7.1.1 `rtc.*` WebRTC P2P / ICE / STUN / TURN / 热故障转移（8 种）

| `type` | 方向 | 关键字段与约束 |
| --- | --- | --- |
| `rtc.ice.config` | Server → 双端 | `iceServers[]`（`≤64` 项，每项 `urls` 必填 `1..16` 条、每条 `≤2048` 字符，`username`/`credential` 可选）、`iceTransportPolicy∈{all,relay}`（`V9_ICE_TRANSPORT_POLICIES`）、`natType∈{unknown,open,full_cone,restricted_cone,port_restricted,symmetric}`（`V9_NAT_TYPES`）、`ttlSec∈[1,604800]`、`issuedAt`（签发时刻 epoch ms，非负） |
| `rtc.turn.credentials` | Server → 双端 | `username`、`credential`（非空字符串）、`urls`（`1..16` 条）、`ttlSec∈[1,604800]`、`expiresAt`（过期时刻 epoch ms）、`region`（签发区域）；凭证格式见 §7.2 |
| `rtc.offer` | 双向 | `roomId`、`sdp`（非空、≤1 MiB）、`transportPref∈{webrtc_dc,quic_dc,ws_relay}`、`mediaUnordered`（媒体通道是否无序，见 §7.3） |
| `rtc.answer` | 双向 | `roomId`、`sdp`（非空、≤1 MiB）、`acceptedTransport∈{webrtc_dc,quic_dc,ws_relay}` |
| `rtc.candidate` | 双向 | `roomId`、`candidate`（空串 `""` 为 end-of-candidates 信号，非空 ≤4096 字符为 trickle ICE 候选）、`sdpMid`（≤256 字符）、`sdpMLineIndex∈[0,65535]`、可选 `candidateType∈{host,srflx,prflx,relay}` |
| `rtc.state` | 双向 | `roomId`、`state∈{new,gathering,checking,connected,completed,degraded,relay_fallback,disconnected,failed}`、`activePath∈{p2p_direct,p2p_stun,turn_relay,ws_relay}`、可选 `selectedPair{localType,remoteType,protocol,rttMs}`（`protocol` ≤32 字符如 `udp`/`tcp`，`rttMs∈[0,1000000]`） |
| `rtc.stats` | 双向 | `roomId`、`rttMs`/`jitterMs∈[0,1000000]`、`lossPct∈[0,100]`、`bitrateKbps∈[0,10000000]`、`bytesSent`/`bytesReceived`/`packetsLost`（安全整数）、`candidateType`、`activePath`、`timestamp`（采样时刻 epoch ms） |
| `rtc.failover` | 双向 | `roomId`、`fromPath`/`toPath∈{p2p_direct,p2p_stun,turn_relay,ws_relay}`、`reason∈{ice_failed,loss_spike,rtt_spike,manual,standby_ready}`、`switchoverMs∈[0,600000]`（实测切换耗时）、`makeBeforeBreak`（新路径是否先于旧路径建立，见 §7.3） |

活跃路径阶梯 `p2p_direct → p2p_stun → turn_relay → ws_relay` 逐级降级，`state=degraded`/`relay_fallback` 为切换中的中间态（不等待 ICE `failed` 即触发：20 ms 心跳漏检、RTT 尖刺、丢包率 ×2 采样越门，见 §7.3）。

#### 7.1.2 `media.*` GPU 硬件编解码、HDR 与逐级流水线遥测（6 种）

| `type` | 方向 | 关键字段与约束 |
| --- | --- | --- |
| `media.hw.probe` | C → A | `roomId`、可选 `vendors[]`（限定探测厂商，≤32 项非空字符串；缺省/空 = 全部）、可选 `includeDecoders` |
| `media.hw.report` | A → C | `roomId`、`platform`、`encoders[]`/`decoders[]`（各 ≤256 项，每项 `MediaHwCodecEntry{vendor,codec,pixelFormats[]≤32,maxWidth/maxHeight∈[1,16384],maxFps∈[0,1000],hwAccelerated,verified}`）、`checkedAt`（探测时刻 epoch ms）；`verified=true` 表示探针已提交真实帧并排空成功（init+submit+drain），未验证条目永不进入协商 |
| `media.pipeline.switch` | C → A | `roomId`、`codec∈{av1,h265,h264,tile}`、`encoderVendor∈{nvenc,vaapi,qsv,amf,videotoolbox,software,tile}`、`chroma∈{420,444}`、`bitDepth∈{8,10}`、`bitrateKbps∈[0,1000000]`、`fps∈[0,1000]`、可选 `keyframeIntervalSec∈[0.01,3600]`、`zeroLatency`；厂商顺序 `NVENC → QSV/oneVPL → AMF → VAAPI（Linux 新增）→ VideoToolbox（macOS 新增）→ MF → 软件（OpenH264/libx264）`，低延迟路径恒 `B=0`（`gop=fps`，clamp 30–120，IDR 响应 PLI，scene-cut 关闭） |
| `media.hdr.config` | 双向 | `roomId`、`enabled`、`transfer∈{sdr,pq_hdr10,hlg}`、`colorPrimaries∈{bt709,bt2020}`、可选 `maxCll`/`maxFall∈[0,100000]`（nits）、`tonemapFallback`（HDR 路径不可用时回退色调映射 SDR，绝不把 PQ 直播给普通 `<video>` 冒充 HDR） |
| `media.datachannel.config` | 双向 | `roomId`、`mediaOrdered`（媒体通道是否有序，v9 默认 `false` 无序，见 §7.3）、`maxRetransmits∈[0,255]`（`0` = 不可靠，媒体帧可丢）、可选 `fecInterleaveDepth∈[0,65535]`（GF(2) 交织 FEC 深度，见 §7.3）、`adaptiveK`（自适应 FEC 冗余 K） |
| `media.g2g.sample` | 双向 | `roomId`、`seq∈[0,4294967295]`、`captureMs`/`encodeMs`/`packetizeMs`/`networkMs`/`dejitterMs`/`decodeMs`/`renderMs`/`e2eeMs`/`totalMs`（各 `∈[0,1000000]`，玻璃到玻璃逐级分段：采集→硬编→封包/FEC→网络→去抖→WebCodecs 硬解→渲染→E2EE）、`timestamp`（采样时刻 epoch ms）；SLA 门控见 §7.3（LAN 管线 p95 ≤16 ms、WAN ≤35 ms 为门控目标） |

硬编/硬解契约：协商元组 `(codec × chroma × bitDepth × HDR)` = 主机硬编能力 × WebCodecs 解码自检（`isConfigSupported` 以实际 SPS/PPS/VPS 构造 codec string，永不伪造 H.264-444/10 配置串）× `codec-policy` 声明式规则；H.264 默认硬剪至 `(420,8)` 除非精确元组探针通过，AV1 硬编仅当探针提交真实帧成功（HEVC-HW 优先于 AV1-SW）；探针缺 `BATCH_DONE` 终结符整批丢弃；`tile_diff` 保留为降级末位。

#### 7.1.3 `host.*` 原生托盘、后台服务与 OS 权限（4 种）

| `type` | 方向 | 关键字段与约束 |
| --- | --- | --- |
| `host.service.status` | A → C | `deviceId`、`installed`、`running`、`serviceManager∈{systemd,launchd,windows_scm,standalone}`、`autoStart`、`version`、`uptimeSec`（安全整数） |
| `host.tray.action` | C → A | `deviceId`、`action∈{show_main,toggle_remote,copy_assist_code,lock_screen,disconnect_all,check_update,restart_service,quit}`（`V9_TRAY_ACTIONS`） |
| `host.driver.status` | A → C | `deviceId`、`platform`、`captureBackend`/`inputBackend`/`audioBackend`/`displayBackend`（后端名，如 `pipewire`/`xdotool`/`pulse`/`xrandr`）、`drivers[]`（≤256 项，每项 `HostDriverEntry{name,kind,available,version?,detail?}`） |
| `host.permissions.report` | A → C | `deviceId`、`platform`、`screenRecording`/`accessibility`/`microphone`/`inputDevice` 各 `∈{granted,denied,unknown,not_required}`、可选 `remediation[]`（≤64 条被拒授权的修复指引，人类可读）；未知项阻断真实后端但不阻断 synthetic 兜底 |

### 7.2 RFC 5389 内嵌 STUN 与 HMAC-SHA1 TURN 临时凭证格式

v9 删除浏览器默认的第三方（Google）STUN 硬编码，改由服务端内嵌自管：

- **内嵌 STUN（`packages/server/src/v9-stun.ts`）**：UDP+TCP `:3478`，仅 RFC 5389 Binding 请求/响应（`XOR-MAPPED-ADDRESS`/`MAPPED-ADDRESS`，`SOFTWARE="YoYoRemote"`，`FINGERPRINT`，cookie `0x2112A442`），逐 IP 令牌桶限流、响应尺寸封顶（防反射放大）、零依赖实现；同一套接字应答 RelayPool 探测。浏览器经 `GET /api/v1/ice-config`（鉴权、房间作用域、`Cache-Control: no-store`）拉取 `rtc.ice.config`，无默认回退（Google STUN 仅显式 dev 标志开启）。
- **TURN 临时凭证（`packages/server/src/v9-turn.ts`，RFC 8656 长期凭证模型）**：

  ```text
  username  = "<exp>:<userId>:<roomHash>"
  credential = base64( HMAC-SHA1(secret, username) )
  ```

  其中 `exp` 为过期时刻 epoch 秒，`userId` 为账号主体标识，`roomHash` 为房间作用域哈希（凭证不可跨房复用）；`secret` 为服务端轮换密钥（带宽限窗轮换，验签常量时间比较，stateless nonce 防重放 600 s，逐用户配额，5 元组权限表 600 s 空闲回收）。默认 TTL 3600 s（上限 86400 s），`rtc.turn.credentials{username,credential,urls,ttlSec,expiresAt,region}` 一次下发、到期前轮换。
- **分配流**：`Allocate` / `Refresh` / `CreatePermission` / `ChannelBind` 全量实现，UDP 为底线，TCP/TLS（`turns:`）应对 UDP 被封网络（v9 的 TLS-relay 等价物，经热备 PC 到达而非 ICE 重启）；错误码按 RFC 8656（`401`/`403`/`486`/`508` → RelayPool 降级选路）。安全不变量：STUN 不可放大、TURN 凭证房间作用域 + 重放保护、DTLS-SRTP 浏览器原生、故障转移永不静默降级（`p2p→ws` 必打标 + 记账，TURN 路径保留 SRTP）。

### 7.3 双 DataChannel 与 `<50ms` make-before-break 热故障转移契约

**双 DataChannel（`yoyo-media` + `yoyo-ctrl`，单 `RTCPeerConnection`、trickle ICE）**：

| 通道 | `ordered` | `maxRetransmits` | 承载 | 约束 |
| --- | --- | --- | --- | --- |
| `yoyo-media` | `false`（无序） | `0`（不可靠） | 二进制媒体帧（视频/音频/文件分片） | 尽力而为、latest-wins；跳过过期帧不阻塞后续帧，消除 v8 单有序通道的队头阻塞 |
| `yoyo-ctrl` | `true`（有序可靠） | —（可靠） | 控制 JSON（输入/剪贴板/控制面消息） | 严格有序送达；靠幂等键/序号去重 |

`media.datachannel.config{mediaOrdered,maxRetransmits,fecInterleaveDepth,adaptiveK}` 在会话开始协商；WebTransport 为同一接口后的未来可选传输（非 v9 要求）。弱网可靠性：GF(2)（异或）分组 FEC + 交织分组（`fecInterleaveDepth`）+ 自适应 K（丢包 >3% 时 K→5）+ NACK/RTX 重传环 + PLI/FIR 节流，门控目标见 §7.3 末弱网 5 档 SLA。

**`<50ms` make-before-break 热切换契约**（v9 原创，UU 4.50 为 ICE-restart 两级切换、无热备）：

1. **热备预连接**：会话建立时即预连备用 `RTCPeerConnection`（`iceTransportPolicy:'relay'`、仅 TURN，经 §7.2 短期凭证）；WebSocket 中继为末级热备。`possible`（轻度劣化）态下 agent 向主备双发媒体帧（dual-send），切换时无需再请求关键帧；切换不换 E2EE 密钥（备用 DTLS 在承载流量前已完成握手）。
2. **预算（控制面间隙 p95 <50 ms）**：检测 ≤25 ms（20 ms 双通道心跳 + 采样；强制触发 = 漏 1 次心跳 + RTT 尖刺，或丢包 >15% ×2 采样，或 `disconnected`——永不等待 ICE `failed`）+ 判定 ≤5 ms + 翻转 ≤5 ms（指针交换；死传输在途消息丢弃，控制面靠幂等键/序号去重）+ 首个备用帧 ≤15 ms。
3. **慢路径与防抖**：背景 `restartIce()`/重探测，稳定 10 s 后才切回主路径；防抖上限 3 次切换/60 s 后锁定并打标；每次切换发 `rtc.failover{fromPath,toPath,reason,switchoverMs,makeBeforeBreak:true}` 并累加 `attempted/success_*_switch*` 计数（形态对标 UU 遥测形状）。`switchoverMs` 为实测值而非宣称值。

**弱网 5 档 SLA 门控目标**（`scripts/v9-weaknet-bench.ts`，p95，1080p 硬编硬解）：LAN 管线 ≤16 ms / WAN（都市光纤 RTT ≤26 ms）≤35 ms；10% Gilbert–Elliott 突发丢包档下交织 GF(2) FEC 包恢复率 **68.7%**（连续分组仅 2.8%——故交织为规范强制、自适应 K→5）+ FEC+RTX 残余 ≤2.0%；热故障转移全档位 **≤50 ms p95（20/20 次）**，冷路径（目标 ~33 ms 单档实测面）仅在预热双发失效时诚实报告。五档完整门控矩阵（渲染比、冻结时长、PLI 纪律、ABR 收敛、输入回显）见 [`re-deep-audit-v9.md`](re-deep-audit-v9.md) §4。

### 7.4 `yoyo-tray` 回环鉴权与 Host 安全契约

`yoyo-tray`（`packages/desktop/src/`，`npm run tray`）是跨平台原生托盘的回环控制守护进程，契约如下（`tray-daemon.ts`）：

- **仅回环绑定**：构造器硬拒绝非 `127.0.0.1` 的 `host`（抛错 `TrayDaemon is loopback-only`），监听地址恒为 `http://127.0.0.1:<port>`（`--port 0` = OS 分配的临时端口）；`localhost` 名字一律拒绝（消除名字型重绑定面）。
- **Host 白名单（DNS 重绑定防御）**：每个请求先于一切处理校验 `Host` 头——仅允许裸 `127.0.0.1` 或 `127.0.0.1:<本进程端口>`；其余（外部域名、`localhost`、端口不符、缺失 Host）回 `403 { "error": "forbidden_host" }`。任何页面嵌入的 token 仅对回环 Host 渲染。
- **逐启动 CSPRNG token 鉴权**：每次启动生成 32 字节随机 hex token（或注入 ≥16 字符的外部 token），请求须携带 `x-yoyo-tray-token` 头（401 `{ "error": "unauthorized" }`），常量时间比对（`timingSafeEqual`）；HTML 外壳仅含页面自调用所需的 token，无其他密钥。请求体上限 64 KiB。
- **动作面**：托盘菜单动作与 `host.tray.action` 的 8 种 `V9_TRAY_ACTIONS` 一一对应；`POST /api/tray/action` 未知动作回 `400 { "error": "unknown_action", actions: [...] }` 并在应用前拒绝；`quit` 在响应后异步停机。状态面 `GET /api/tray/status` 与 `GET /api/tray/assist-code` 同受 token 门控。
- **响应头硬化**：HTML 响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'`；未知路径 404 `{ "error": "not_found", path }`。

---

## 8. YRP v10 扩展（真 UDP WebRTC DTLS-SCTP / 内嵌 RFC 5766 TURN / C11 N-API 原生核 / 持久 ffmpeg + WebGL2 渲染，加性扩展，v1–v9 字节不变）

本节为追加规范：§1–§7 描述的 v1–v9 线协议、32 字节 `YRM1` 头、全部 `FrameType`（1..13）与控制消息**全部保持不变**（`PROTOCOL_VERSION` 恒为 `1`）。v10 不新增帧型、不新增控制 `type`、不改任何既有字节布局；它把 v9 的 WebRTC/媒体契约落为**真实可运行的传输与原生实现**，并新增一层 SCTP 分片重组 framing（`YC`，§8.2）。实现锚：[`packages/agent/src/v10-real-webrtc.ts`](../packages/agent/src/v10-real-webrtc.ts)、[`packages/server/src/v10-turn-server.ts`](../packages/server/src/v10-turn-server.ts)、[`packages/native-core/`](../packages/native-core/build.mjs)、[`packages/agent/src/v10-live-codec-stream.ts`](../packages/agent/src/v10-live-codec-stream.ts)。

### 8.1 真 UDP WebRTC（`werift`）双 DataChannel 与 `<5ms` WS 热备

`RealWebRtcPeer`（`v10-real-webrtc.ts`）以 `werift` `RTCPeerConnection` 跑真实 RFC 8445 ICE（host/srflx/relay 候选经配置的 STUN/TURN `iceServers`）+ DTLS 1.2 + SCTP，与浏览器原生 `RTCPeerConnection` 互通（标准 SDP、BUNDLE、trickle ICE；`rtc.offer`/`rtc.answer`/`rtc.candidate`/`rtc.state`/`rtc.failover` 均为 v9 信令形状）。双通道单 PC 并存：

| 通道 | 参数 | 承载 |
| --- | --- | --- |
| `yoyo-media`（`V10_MEDIA_LABEL`） | `{ ordered: false, maxRetransmits: 0 }` | 二进制 YRP 媒体帧（视频/音频/光标），零队头阻塞；大于 16 KiB 者经 §8.2 `YC` 分片 |
| `yoyo-ctrl`（`V10_CTRL_LABEL`） | `{ ordered: true }` | 有序可靠控制 JSON / 输入消息；大 JSON 复用同一 `YC` 分片 |

**WS 热备（`<5ms` 切换）**：`sendMedia()`/`sendControl()` 在对应通道 `open` 时走 SCTP；否则（connecting/closed/failed）**同步**回退到注入的 `wsFallbackSend`，实测切换耗时记入 `rtc.failover{fromPath,toPath:"ws_relay",reason,switchoverMs,makeBeforeBreak:false}` 与 `getStats().lastSwitchoverMs`——切换间隙为亚毫秒至毫秒级（设计目标 `<5ms`，上报值为实测值而非宣称值）。

### 8.2 `YC` 8 字节 SCTP 分片 / 重组 framing（>16 KiB 的 YRP 帧）

常量（`v10-real-webrtc.ts`）：`V10_MEDIA_DIRECT_MAX = V10_CHUNK_WIRE_MAX = 16*1024 = 16384`，`V10_REASSEMBLY_HEADER_LEN = 8`，分片载荷上限 `CHUNK_PAYLOAD_MAX = 16384 − 8 = 16376`。帧长 `≤16384` 直接整帧发送（无头）；更长帧切成每片 wire ≤16384 字节的 SCTP 消息，每片带如下 **8 字节大端重组头** 后紧跟该片载荷：

| 偏移 | 长度 | 类型 | 字段 | 说明 |
| --- | --- | --- | --- | --- |
| `0` | 1 B | `u8` | `magic[0]` | 固定 `0x59`（`'Y'`，`REASSEMBLY_MAGIC_0`） |
| `1` | 1 B | `u8` | `magic[1]` | 固定 `0x43`（`'C'`，`REASSEMBLY_MAGIC_1`） |
| `2` | 3 B | `u24BE` | `totalLen` | 原始帧总长（`wire[2]=(total>>16)&0xff`、`wire[3]=(total>>8)&0xff`、`wire[4]=total&0xff`） |
| `5` | 2 B | `u16BE` | `chunkIdx` | 分片序号，自 0 递增（`wire[5]=(idx>>8)&0xff`、`wire[6]=idx&0xff`） |
| `7` | 1 B | `u8` | `frameSeq` | 每通道单调计数器 `& 0xff`（media/ctrl 各一份），标识所属原始帧（`wire[7]=seq`） |
| `8` | `≤16376` B | `bytes` | `chunkPayload` | 原始帧的第 `chunkIdx` 片（按 `CHUNK_PAYLOAD_MAX` 步进切分） |

**重组契约**（`reassemble()`）：以 `magic` 两字节判别分片（`isChunk`）；解出 `total=(b[2]<<16)|(b[3]<<8)|b[4]`、`idx=(b[5]<<8)|b[6]`、`seq=b[7]`；`total ≤16384` 或 `total > MAX_ASSEMBLED_LEN（16 MiB）` 视为非法丢弃。分片按 `chunkIdx` 存入以 `` `${seq}:${total}` `` 为键的装配槽，允许**乱序到达**；期望片数 `expected = ceil(total / 16376)`，集齐后按序拼装为恰 `total` 字节的原始帧再交付（缺片则整装配作废）。装配 TTL `ASSEMBLY_TTL_MS = 5000`，每次入片时顺带清扫过期装配。非分片消息原样透传（media → `onMediaFrame`，ctrl → JSON 解析后 `onControlMsg`）。如此任一 SCTP 消息永不越过对端通告的 `a=max-message-size`。

### 8.3 内嵌 RFC 5766 UDP4 TURN 中继服务器

`EmbeddedTurnServer`（[`packages/server/src/v10-turn-server.ts`](../packages/server/src/v10-turn-server.ts)）是零依赖（仅 `node:dgram` + `node:crypto`）的真实 TURN 服务器，使对称 × 对称 NAT 亦可 100% 自托管 UDP 中继、无需外部 coturn。监听端口由 `EmbeddedTurnServerOptions.port` 给出（宿主进程通常由环境变量 **`YOYO_TURN_PORT`** 注入；`0` = OS 临时分配，绑定地址默认 `0.0.0.0`、`udp4`）；`realm` 默认 `"yoyoremote"`，`SOFTWARE` 默认 `"YoYoRemote/10 TURN"`。

**鉴权（长期凭证）**：凭证由 `TurnCredentialBroker`（v9）签发短时对——`username = "<exp>:<userId>[:<roomHash>]"`、`credential = base64(HMAC-SHA256(brokerSecret, username))`。未认证 `Allocate` 先回 **`401` + `REALM(0x0014)` + `NONCE(0x0015)`** 挑战（nonce 有效期默认 3600s）；服务器以 `broker.verifyCredential()` 做过期 + 常量时间 HMAC 校验，再验 `MESSAGE-INTEGRITY(0x0008)`，其中长期密钥 `key = MD5(username ":" realm ":" credential)`、`MESSAGE-INTEGRITY = HMAC-SHA1(key, 消息)`（长度字段按 RFC 5389 调整）。校验失败一律回 401 并累加 `authFailures`。

| 方法 | 类型 | 语义 |
| --- | --- | --- |
| `Allocate` | `0x0003 → 0x0103` | 成功回 `XOR-RELAYED-ADDRESS`/`XOR-MAPPED-ADDRESS`/`LIFETIME`；每分配建一个真实临时 UDP4 中继 socket |
| `Refresh` | `0x0004 → 0x0104` | 续期分配；`lifetime=0` 删除分配（默认 lifetime 600s，上限 3600s） |
| `CreatePermission` | `0x0008 → 0x0108` | 为对端 IP 安装 permission（同为长期凭证鉴权面） |
| `ChannelBind` | `0x0009 → 0x0109` | 将信道号 `0x4000..0x7FFE` 绑到对端地址 |
| `Send Indication` | `0x0016` | 客户 → 中继 socket → 对端 |
| `Data Indication` | `0x0017` | 对端 → 中继 socket → 客户 |
| `ChannelData` | `0x4000..0x7FFE`（4 字节头） | 双向快速路径（通道已绑定时优先 ChannelData） |

同文件另含真实客户端 `TurnUdpClient`（自动 401-nonce 重试、走完 `Allocate → CreatePermission → ChannelBind → Send/ChannelData`），供 agent 集成与测试对环使用。

### 8.4 编译 C11 N-API 原生核（`npm run build:native`）

三个 addons 均输出到 `packages/native-core/build/`（已加入 `.gitignore`：`packages/native-core/build/`，二进制为平台相关生成物，仓库不收录）。统一入口 `npm run build:native` 依次调用下列各构建入口（幂等可重入）：

| addon | 源码 | 构建入口 | 能力 |
| --- | --- | --- | --- |
| `yoyo_native.node` | `src/simd_core.c` + `src/addon.c`（`NAPI_MODULE(yoyo_native, …)`） | `node packages/native-core/build.mjs`（`gcc -O3 -fPIC -shared -std=c11 -Wall -Wextra -I<node-include>`，include 由 `process.execPath` 推导） | SIMD tile-diff 变更检测、RGBA downscale、`u64` 向量化 XOR-FEC parity |
| `yoyo_opus.node` | `src/opus_bridge.c`（`NAPI_MODULE(NODE_GYP_MODULE_NAME, …)`，dlopen 系统 `libopus.so.0`，面向 libopus 1.5.2 桥接面） | `buildOpusAddon({force:true})`（[`opus.ts`](../packages/native-core/opus.ts)；`-DNAPI_VERSION=8 -DNODE_GYP_MODULE_NAME=yoyo_opus … -ldl`，源码新于产物时自动重建） | `NativeOpusEncoder`/`NativeOpusDecoder` 真编解码；默认 48 kHz、`OPUS_APPLICATION_RESTRICTED_LOWDELAY(2051)`、32 kbps；`decodeFrame(null, …)` = PLC 丢包掩盖；`getNativeOpusVersion()` 回报运行时 libopus 版本 |
| `yoyo_x11_hid.node` | `src/x11_hid.c`（`NAPI_MODULE(yoyo_x11_hid, …)`，dlopen `libX11.so.6`/`libXext.so.6`/`libXtst.so.6`，无 X11 开发包依赖） | `buildX11HidAddon()`（[`x11-hid.ts`](../packages/native-core/x11-hid.ts)）给出规范产物路径，规范编译行：`gcc -O3 -fPIC -shared -std=c11 -I<node-include> src/x11_hid.c -o build/yoyo_x11_hid.node -ldl` | 截图：零拷贝 MIT-SHM `XShmGetImage` 优先、`XGetImage` 自动兜底；注入：XTest 假运动/按键/键码事件；`/dev/uinput` 以真实 `<linux/uinput.h>` 常量探测 |

构建哲学与 `build.mjs` 一致：缺 gcc / 缺 Node 头时**警告并跳过（exit 0）**，绝不让 `npm install` 硬失败；TS 封装层随即服务字节级等价的 JS 兜底（`yoyo_native`）或诚实探测失败（opus 返回 `isNativeOpusAvailable() === false`）。

### 8.5 持久直播流 + WebCodecs Opus + WebGL2 HDR + 120Hz 输入

- **持久 `ffmpeg` 直播**（[`v10-live-codec-stream.ts`](../packages/agent/src/v10-live-codec-stream.ts)）：每编解码器世代仅 spawn **一个常驻** `ffmpeg` 子进程（`rawvideo/rgba pipe:0 → pipe:1`，zerolatency 预设），软编默认 `libx264`（H.264 Annex-B，SPS+PPS+IDR 捆绑为一关键帧 AU）/ `libx265`（H.265 Annex-B，VPS+SPS+PPS+IDR）/ `libsvtav1`（AV1 IVF，关键帧携带 Sequence Header OBU）；硬件厂商经 `opts.vendor`（nvenc/vaapi/qsv/vulkan/amf/videotoolbox）映射同名编码器。每 AU 包入 `YRM1` 的 `VIDEO_H264(4)`/`VIDEO_H265(9)`/`VIDEO_AV1(10)`，首 AU 自足、Chromium WebCodecs `VideoDecoder` 可直接配置解码，`yrp-dissector` 可见参数集。
- **WebCodecs Opus**：控制器侧 [`apps/controller/v10-audio-opus.js`](../apps/controller/v10-audio-opus.js) 以 WebCodecs 解码 Opus（配合 agent 侧 `v10-real-audio.ts` 的原生 opus 编码面），与 §8.4 `yoyo_opus.node` 同一包格式（`AUDIO_OPUS=5`/`AUDIO_MIC_OPUS=13`）。
- **WebGL2 HDR10/HLG + CAS 锐化**（[`apps/controller/v10-webgl2-renderer.js`](../apps/controller/v10-webgl2-renderer.js)）：GLSL 300 es 全屏四边形，`VideoFrame` 经 `texImage2D` 零拷贝上传；`u_hdrMode=1` ST.2084 PQ（HDR10）EOTF → 曝光 → ACES Filmic（Narkowicz）压至 SDR，`u_hdrMode=2` HLG 逆 OETF → 同一 ACES，`0` 为 SDR 直通；Contrast-Adaptive Sharpening 以 `sqrt(minNeighbor/maxNeighbor)` 逐通道自适应锐化（`u_sharpness 0..1`）；0/90/180/270 旋转仅改 UV；WebGL2 不可用时回退 Canvas2D。
- **120Hz 手柄 / 触控 / 陀螺**（[`apps/controller/v10-mobile-gamepad.js`](../apps/controller/v10-mobile-gamepad.js)）：`GamepadBridgeV10` 默认 **120 Hz** `setInterval` 轮询（不用 rAF，避免刷新率封顶），≤4 槽径向死区 + delta 去重后发 `gamepad.state`，`gamepad.rumble` 走 `dual-rumble` 振子（无执行器时 `navigator.vibrate` 兜底）；`MobileTouchGestureV10` 输出 tap/长按右键/pinch/双指滚动等语义手势；`GyroAimControllerV10` 将 `DeviceOrientationEvent` 转相对鼠标位移供 FPS 瞄准。

### 8.6 v10 验证命令

```bash
npm run build:native        # 构建 yoyo_native.node / yoyo_opus.node / yoyo_x11_hid.node 至 packages/native-core/build/
npm run e2e:v10:chromium    # node scripts/v10-real-chromium-e2e.mjs —— werift Agent ↔ 真 Chromium RTCPeerConnection
npm run bench:v10           # node scripts/v10-native-bench.ts —— 原生核（SIMD tile-diff/downscale/XOR-FEC + opus）微基准
```

---

## 9. YRP v11 扩展（真 4:4:4/HDR 色彩协商 / 五级 QoS / 隐私幕布与 Healthd / Wacom 笔压 / 富剪贴板并行传输 / 旗舰胶囊与性能 HUD-Pro，加性扩展，v1–v10 字节不变）

本节为追加规范：§1–§8 描述的 v1–v10 线协议、32 字节 `YRM1` 头、全部 `FrameType`（1..13）与既有控制消息**全部保持不变**（`PROTOCOL_VERSION` 恒为 `1`，新增消息皆为扁平 `v: 1` JSON）。v11 新增 **35 种控制平面消息、六大消息族**（媒体颜色/GCC、显示/隐私/WoL、输入/笔/宏、剪贴板/并行文件、音频 DSP/路由、会话窗口捕获），由 [`packages/protocol/src/v11-types.ts`](../packages/protocol/src/v11-types.ts) 严格类型化并逐条运行时校验（`isV11ControlMessage` + `V11_VALIDATORS` 分发 + 各族守卫 `isV11MediaMessage`/`isV11DisplayMessage`/`isV11InputMessage`/`isV11ClipboardMessage`/`isV11AudioMessage`/`isV11SessionMessage`，未知字段容忍、已知字段须精确类型与范围）。本节依据 clean-room REA 深审 [`docs/re-deep-audit-v11.md`](re-deep-audit-v11.md)（八支柱证据 `.re/evidence/v11/01..08.md` 合成，与 UU Remote 4.50 的逐项 Parity/Surpass 矩阵见其 §8）。

### 9.1 全览：35 种消息 × 六大族

| 族 | 数量 | 消息 `type` | 守卫 |
| --- | --- | --- | --- |
| 媒体（色彩/GCC/QoS） | 4 | `media.color.config` · `media.bitrate.set` · `media.quirks.report` · `media.qos.stats` | `isV11MediaMessage` |
| 显示/隐私/WoL | 8 | `display.topology.apply` · `display.virtual.create` · `display.virtual.remove` · `privacy.curtain.set` · `privacy.curtain.state` · `host.power.action` · `host.wol.send` · `healthd.status` | `isV11DisplayMessage` |
| 输入/笔/宏/键位 | 7 | `input.fps_lock.set` · `input.hotkeys.config` · `input.kbd.heartbeat` · `input.pen` · `input.macro.run` · `input.multitouch` · `keymap.vkplan.sync` | `isV11InputMessage` |
| 剪贴板/并行文件 | 10 | `clip.format_list` · `clip.ask` · `clip.confirm` · `clip.block` · `clip.text_change` · `file.ole_drop` · `file.parallel.init` · `file.parallel.chunk` · `file.parallel.ack` · `file.parallel.resume` | `isV11ClipboardMessage` |
| 音频 DSP/路由 | 3 | `audio.privacy_mute.set` · `audio.dsp.config` · `audio.route.set` | `isV11AudioMessage` |
| 会话窗口 | 3 | `session.window.list` · `session.window.list.res` · `session.window.capture` | `isV11SessionMessage` |

服务器中继契约（`packages/server/src/hub.ts`）：校验通过的 v11 消息按房间作用域转发——控制器→Agent（色彩/码率/拓扑/隐私/电源/WoL/FPS 锁/热键/心跳/笔/宏/多点触控/VKPlan/音频/窗口列表与捕获/OLE 丢放）、Agent→控制器（`media.quirks.report`、`media.qos.stats`、`privacy.curtain.state`、`healthd.status`、`session.window.list.res`）、双向（`clip.*`、`file.parallel.*`，永不回送发送方）；**校验失败的 v11 消息直接丢弃**，绝不落入未校验的 V2 兜底中继。

### 9.2 媒体：色彩协商元组 / GCC 码率窗 / GPU 怪癖 / 五级 QoS

- **`media.color.config`** 携带与 UU 一致的协商元组 `(codec, chromaSampling: "420"|"444", bitDepthMinus8: 0|2, hdr, colorEncoding: "bt601"|"bt709"|"bt2020", fullRange, pixelFormat: "NV12"|"P010"|"Y410"|"AYUV"|"I444"|"BGRA"|"RGBA", hdrMeta?)`；深度恒以 **bit_depth−8** 传输（8→0、10→2），任一轴变化即重启编码器世代。`hdrMeta` 为显式结构体 `{red,green,blue,whitePoint:{x,y}, luminanceMin, luminanceMax, maxFullFrameLuminance?, maxContentLightLevel?, bitsPerColor?}`（UU 侧为 H.273 不透明 u8 id 映射，v11 用具名编码消除歧义）。静默色度降采样是**丢帧**而非兜底（与 UU `stream chroma is 4:4:4 but the decoded buffer has no i444 plane; dropping pixel frame` 一致）。
- **`media.bitrate.set`** `{minBps, startBps, maxBps, maxProbeBps, tier: "low"|"balanced"|"high"|"ultra"|"custom"}`，强制 `min ≤ start ≤ max ≤ probe`；Agent 侧 GCC 控制器（延迟梯度 Trendline + 链路压力检测 + 丢包 EWMA + 统一 AIMD + Pacer 前准入）消费该窗口，PLI/IDR 恢复有 600ms 下限节流。
- **`media.quirks.report`** `{encoder, quirkId, action: "none"|"disable_codec"|"force_420"|"force_8bit"|"force_software"|"skip_probe", codec?, vendor?, gpuFingerprint?, adapterId?, quirks?[]}`：GPU 怪癖引擎的归一化结论（对标 UU `streamer-config.json` 的 ConfigUtils 匹配器；软件探针结果永不写入指纹缓存，以免污染硬件缓存）。
- **`media.qos.stats`**（Agent 每 1000ms 会话期推送、HUD 以 250ms 节拍消费）`{stages:{capture,encode,pacer,network,decode,render: {avgMs,p50Ms,p90Ms,p99Ms}}, total?, fps:{capture,encode,recv,render}, fec:{recovered,lost,recoveredPct?,lostPct?}, transport: "p2p_direct"|"p2p_stun"|"turn_relay"|"ws_relay"|"webrtc_dc"|"quic_dc", bitrateBps?, lossPct?, jitterMs?, rttMs?, timestamp?}`——字段级校验摄入（对标 UU `OnQosStats` 的 `qos_stats_parse result=failed reason=invalid_*` 契约形状）。

### 9.3 显示 / 隐私 / 电源 / WoL / Healthd

- **`display.topology.apply`** `{mode: "single"|"multi"|"super_screen"|"popout", chooseType?, activeScreenId?, windowCaptureId?, screens?[]}` 与 **`display.virtual.create/remove`** `{width,height,refreshRate?,virtualId?,screenId?,edidPreset?}` / `{screenId,virtualId?}`：服务器权威拓扑模型（超级屏拼缝、异构 DPI 指针映射、虚拟显示生命周期），与既有 v6 超级屏/v8 虚拟显示面互补而非替代。
- **`privacy.curtain.set`** `{mode: "off"|"normal"|"enhanced"}` → Agent 必回 **`privacy.curtain.state`** `{mode, active, restored?, reason?}`：*normal* = 捕获排除的覆盖窗 + 本地输入阻断；*enhanced* = 物理关屏 + 虚拟独占（不可用时自动回退 normal，永不向控制器暴露失败态）。
- **`host.power.action`** `{action: "REBOOT"|"LOCK"|"SHUTDOWN"|"SLEEP"|"AUTO_UNLOCK"|"CAD_SAS", confirm?}` 六动作集与 UU 一致；破坏性动作默认 dry-run，仅 `YOYO_ALLOW_LIVE_POWER=1` 时真实执行。
- **`host.wol.send`** `{mac, broadcast?, port?}`：真实 102 字节 UDP 魔术包（`6×0xFF + 16×MAC`），MAC 支持冒号/横线/点分/裸四种格式，拒绝全零与多播地址。
- **`healthd.status`** `{status: "healthy"|"degraded"|"restarting"|"crashed"|"unknown", supervised?, restarts?, uptimeSec?, lastCrashReason?, privacyRestored?}`：**Healthd 拥有隐私幕布的崩溃恢复**——宿主 Agent 崩溃后守护进程确定性重放/回滚幕布与拓扑并以 `privacyRestored` 上报（UU 为尽力恢复，本项为 v11 超越项，见深审矩阵 #9）。

### 9.4 输入：FPS 锁 / 热键透传 / 心跳 / Wacom 笔 / 宏 / 多点触控 / VKPlan

- **`input.fps_lock.set`** `{enabled, sensitivity, curve: "linear"|"exponential"|"sqrt"|"smoothstep", aggregation}`：相对鼠标锁定（s16 ±32767 增量、灵敏度钳位、聚合与分数残差累积，慢速微瞄不丢亚像素；UU 的缩放/合并数学不可见，v11 明示 prescribed 曲线模型）。
- **`input.hotkeys.config`** `{sendSystemShortcuts, localExceptions[], unlockCombo}` + **`input.kbd.heartbeat`** `{seq?, keysDown?, timestamp?}`：系统快捷键透传 + 防卡键三联（失焦全释放、Heartbeat 看门狗自动中性化、断开全释放）。
- **`input.pen`** `{pressure: 0..1, pressure8192?, tiltX?, tiltY?, twist?, buttons: {tip,barrel,eraser}|number, hover?, x, y}`：全保真 Wacom 笔（8192 级压力、倾斜、扭转、笔杆/橡皮、悬停）。**UU 4.50 在每一层（HID 描述符/字符串/Wintab/Windows Ink）均无笔路径**——本项为 v11 原创超越（深审矩阵 #13）。
- **`input.macro.run`** `{id, steps:[{action?,key?,vk?,text?,delayMs?,x?,y?,button?}], name?}`、`input.multitouch` `{points:[{id,x,y,pressure?,radius?,phase?,tiltX?,tiltY?}]}`、`keymap.vkplan.sync` `{vkPlan|plan, planId?, revision?, action?}`：宏序列、多点触控与 VKPlan 键位方案同步（触控工作室导出的 `config_info + virtual_keys` 信封即该负载形状）。

### 9.5 富剪贴板（SHA-256 去重）与 N 路并行分块传输

- **富剪贴板协商**：`clip.format_list` `{formats, transferId?, seq?}` → `clip.ask` `{transferId, mime?, sizeBytes?, reason?}` → `clip.confirm` `{transferId, accepted}` → `clip.block` `{transferId, index, totalIndexes?, mime, dataB64, sha256?}` 分块交付；小文本走快速路径 **`clip.text_change`** `{text, sha256?, seq?}`。每项负载携带 **SHA-256 内容哈希**做回声抑制——重编码后仍成立（UU 为序/标志型易碎抑制，本项为 v11 超越，深审矩阵 #16）。
- **`file.ole_drop`** `{transferId, files:[{name,size,mime?,sha256?}], x, y, screenId?}`：拖放到画面的归一化坐标契约。
- **并行分块传输**：`file.parallel.init` `{transferId, fileName, sizeBytes, chunkSize, parallelism?, chunkCount?, mime?, sha256?}` → `file.parallel.chunk` `{transferId, index, offset, dataB64, sha256?, isLast?}` → `file.parallel.ack` `{transferId, index, receivedBytes?, ok?}` → `file.parallel.resume` `{transferId, receivedIndexes?, receivedBytes?, nextIndex?}`：默认 **N=4 并发、256 KiB 分片**、逐片 SHA-256 + 位图续传（UU 为串行 FTP 单流，本项为 v11 超越，深审矩阵 #17）。

### 9.6 音频：隐私静音 / DSP 配置 / 路由场景

- **`audio.privacy_mute.set`** `{muteHostSpeakers}`：显式宿主扬声器静音开关（UU 只有虚拟端点替换、无此开关，实证阴性——v11 超越项）。
- **`audio.dsp.config`** `{hpf: boolean|number, ans, agc2, aec, vad, dtx, fec, profile: "voice"|"music"|"gaming"|"low_latency"|"off"}`：显式标志 + 场景档（UU 的 DSP 常量不可见，v11 明示 prescribed 值）。
- **`audio.route.set`** `{playbackDeviceId?, captureDeviceId?, scene?: "default"|"privacy"|"meeting"|"gaming", muteHostSpeakers?}`：端点路由 + 场景（含逐应用混音 UI 层）。

### 9.7 会话窗口与控制器旗舰面（胶囊 / HUD-Pro / 多屏弹出 / PiP / 触控工作室）

- **`session.window.list`** `{requestId?}` → Agent 回 **`session.window.list.res`** `{windows:[{id,title,appName?,pid?,bounds?,screenId?,minimized?}], requestId?}` → **`session.window.capture`** `{windowId, mode?: "window"|"screen", activeScreenId?}`（RemoteApp 单窗模式以服务器为事实源；`windowId:null` 回桌面）。
- **控制器旗舰面**（[`apps/controller/`](../apps/controller/) 经典脚本 UMD，零构建）：
  - `v11-flagship-capsule.js` `FlagshipSessionCapsuleV11`：可停靠（top/left/right）的悬浮胶囊工具栏（空闲自动收起为拉环、展开时弹出五组动作）；动作注册表直接发出上表 v11 消息（`quality.chroma444`→`media.color.config`、隐私幕布→`privacy.curtain.set`、本机 **PNG 截图**与 **WebM 本地录制**——GameViewer.exe 实证无录制/截图，v11 超越项）；硬性只读门（`viewOnly` 时禁用一切变更动作）。
  - `v11-perf-hud-pro.js` `PerfHudProV11`：紧凑遥测丸 + 可拖拽展开面板（`Ctrl+Shift+O`），120 样本环形缓冲（p50/p95/p99）、五级瀑布图 + 双火花线（时延/FPS·码率）以 60fps 活渲染、瓶颈裁决 `excellent|good|degraded|critical`——UU 仅数字对话框，本项为 v11 超越（深审矩阵 #6）。`handleMessage` 同时接受 `media.qos.stats` 与 `media.color.config`。
  - `v11-multimon-pip.js`：`MultiMonitorPopoutManagerV11`（独立弹出窗 + BroadcastChannel 同步）、`PictureInPictureControllerV11`（真 PiP 优先、迷你窗回退并还原几何）、`CanvasDropAndRichPasteV11`（画布拖放/OLE + 富粘贴，`sendTextPaste`→`clip.text_change`）。
  - `v11-touch-gamepad-studio.js`：`TouchGamepadStudioV11`（五预设 `xbox/ps5/fps_touch/moba_touch/rpg_touch`、`exportPlan()` VKPlan 信封、`syncToCloud()`→`keymap.vkplan.sync`）与 `StylusPenInputBridgeV11`（监听 `pointerType==="pen"`，其余忽略；`simulatePen()` 为无硬件测试路径）。
  - `apps/controller/app.js` 的 `bindV11Features()` 在会话开始时挂载上述组件并转发消息，对外暴露 `window.__yoyoV11 = {capsule, perfHud, multiMon, pip, dropPaste, touchStudio, penBridge, lastQos, privacyMode, chromaSampling}` 供实时检视与 E2E 验证；会话结束统一 teardown（零句柄泄漏）。样式见 `v11-styles.css`，SW 缓存版本 `yoyoremote-v11`（v8–v10 版本保留在旧版清理名单中）。

### 9.8 v11 REST 面

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /api/health` | 无 | 增 `v11: true`（v8/v9/v10、STUN/TURN 端口等既有字段全保留） |
| `GET /api/v1/v11/capabilities` | 无 | `{v11:true, features:{…23 项…}}`：`chroma444, hdr10, gpuQuirks, gccRateControl, fiveStageQos, privacyCurtain, healthdPrivacyRecovery, virtualDisplay, wakeOnLan, fpsMouseLock, antiStuckKeys, stylusPen, macros, richClipboard, parallelTransfer, audioDsp, perAppMixer, flagshipCapsule, perfHudPro, multiMonPopout, pip, webmRecording, touchGamepadStudio`（恒 `true`） |
| `POST /api/v1/devices/:id/wol` | Bearer | v11 WoL：体 `{mac, broadcast?, port?}`，MAC 校验失败回 `400`；通过后尝试真实魔术包发送（本地 UDP 失败不使请求失败），成功回 `{ok:true, queued:true, mac}`；设备存在时记录 `device.wol` 审计（复数路由与既有单数路由并存） |

### 9.9 Agent 引擎映射与验证命令

Agent（[`packages/agent/src/index.ts`](../packages/agent/src/index.ts)）按会话惰性实例化（空闲零开销）：`ColorPipelineNegotiator`/`GpuQuirkEngine`/`GccRateController`/`FiveStageQosTracker`（[`v11-chroma444-abr.ts`](../packages/agent/src/v11-chroma444-abr.ts)）处理色彩/码率并每秒发 `media.qos.stats`（会话启动先发 `media.quirks.report`）；`DisplayTopologyManager`/`PrivacyCurtainController`/`HealthdWatchdog`/`WakeOnLanSender`/`PowerActionController`（[`v11-display-privacy-wol.ts`](../packages/agent/src/v11-display-privacy-wol.ts)）处理拓扑/幕布/电源/WoL/窗口列表，teardown 保证幕布与拓扑确定性还原；`FpsRelativeMouseEngine`/`SystemHotkeyRouter`/`AntiStuckKeyGuard`/`StylusPenBridge`/`MacroComboEngine`/`MultiTouchDispatcher`（[`v11-input-pen-macro.ts`](../packages/agent/src/v11-input-pen-macro.ts)）处理输入全家桶；`RichClipboardEngine`/`ParallelChunkedTransferEngine`（[`v11-rich-clipboard-transfer.ts`](../packages/agent/src/v11-rich-clipboard-transfer.ts)，严格限制在既有文件根内）；`AudioDspPipeline`/`AudioRoutingManager`（[`v11-audio-dsp-routing.ts`](../packages/agent/src/v11-audio-dsp-routing.ts)，断开必解除静音）。持久编码器在 `chromaSampling: "444"` 或 10-bit/HDR 时切换至 `yuv444p/high444`、`yuv420p10le + bt2020 + smpte2084` 参数串（默认值与 v10 完全一致）。未知数寄存器（HID 缩放数学、GCC 常量、QoS 推送节拍等）以 prescribed 值明示、永不冒充 UU 原值，见深审 §9。

```bash
node --test test/v11-protocol.test.ts          # 35 消息模式/族守卫/畸形拒绝
npm run e2e:v11:chromium                        # 真 Xvfb+MIT-SHM Agent + 真 Chromium：WOL 校验/胶囊/幕布回执/4:4:4/截图/HUD 活 QoS/笔迹/剪贴板/VKPlan
```
