<img src="assets/icon.svg" width="64" height="64" alt="">

# YoYoRemote v8（UU 远程 4.50 全栈 REA 逆向复刻 & 行业全维度超越旗舰版）

> **免费开源、默认零知识端到端加密、零构建浏览器 / PWA 直连的高性能远程桌面平台** —— 基于对网易 **UU 远程 4.50** 的完整 REA（`reverse-engineer-anything`）深度逆向审计（[`docs/re-deep-audit-v8.md`](docs/re-deep-audit-v8.md)：**84 个 REA `evidence_id`，横跨 29 个 UU 二进制/工件**，12 份子系统证据报告合成），以 clean-room 方式 1:1 复刻 UU 的契约面（动词、状态机、字段语汇与端点形状），并在零信任安全、舰队运维、文件/终端内核与插件生态上**全面超越 UU 本身及其全部竞品**（RustDesk OSS/Pro、Parsec、Sunshine+Moonlight、AnyDesk、ToDesk）。

---

## 实测性能基准（1920×1080，60 帧实测 `npm run bench`）

| 1080p 场景 | 原始 RGBA | YRP 脏矩形 + Deflate | 带宽节省率 | 中位编码 | 中位解码 | 端到端编解码 |
| --- | --- | --- | --- | --- | --- | --- |
| **静态桌面（Static）** | 580.61 MB | **1.77 MB** | **−99.7%** | **0.98 ms** | **0.00 ms** | **0.98 ms** |
| **局部更新（Partial）** | 580.61 MB | **3.85 MB** | **−99.3%** | **2.46 ms** | **0.29 ms** | **2.75 ms** |
| **全屏运动（Full Motion）** | 580.61 MB | **124.97 MB** | **−78.5%** | 118.83 ms | 17.52 ms | 136.35 ms |

---

## v8 核心能力全景（UU 远程 4.50 全栈 REA 复刻 & 行业全维度超越）

每项突破均有 REA 证据锚（[`docs/re-deep-audit-v8.md`](docs/re-deep-audit-v8.md) §0/§1，84 个 `evidence_id`）：

- **开放二进制与控制协议（`packages/protocol` — YRP v1–v8，13 帧型 + 68 种扩展控制消息）**：
  - 向后兼容铁律：`PROTOCOL_VERSION` 恒为 `1`、32 字节大端 `YRM1` 头字节不变；覆盖全部 **13 种媒体/数据帧**：`VIDEO_RGBA`、`VIDEO_TILE_DIFF`（64×64 SIMD 分带跳过脏矩形）、`VIDEO_JPEG`、`VIDEO_H264`（Annex-B）、`AUDIO_OPUS`、`FILE_CHUNK`（64 位大文件偏移 + SHA-256）、`E2EE_WRAPPED`、`TUNNEL_DATA`，以及 v8 新增的 **`VIDEO_H265`（9）**、**`VIDEO_AV1`（10）**、**`CURSOR_SHAPE`（11，硬件光标形状字典）**、**`MEDIA_FEEDBACK`（12，NACK/PLI/FIR/XOR-FEC）**、**`AUDIO_MIC_OPUS`（13，控制器麦克风双向音频）**。
  - 规范冻结于 [`docs/protocol-spec.md`](docs/protocol-spec.md) §6：逐字节布局、46 种 v8 控制消息目录与 `yoyo-cli` 退出码契约；内置 **Wireshark 级 CLI dissector**（[`scripts/yrp-dissector.ts`](scripts/yrp-dissector.ts)，含 H.265 NAL / AV1 OBU / 光标形状 / FEC 分组全剖析）。
  - **多编解码联合协商引擎**（[`v8-codec-fec.ts`](packages/agent/src/v8-codec-fec.ts)）：`(codec × chroma × depth × HDR)` 矩阵 = 主机编码能力 × WebCodecs 解码自检 × `codec-policy` 声明式三元组规则（对标 UU `streamer-config.json`：GPU 正则黑名单 / 机型封顶 / 驱动年份熔断），独立探针 `CodecDetectorProbe` 复刻 UU `--batch` 探测面（`BATCH_DIAG/BATCH_DONE`），坏编码器永不被协商；`tile_diff` 保留为降级末位。
  - **媒体可靠性层**：NACK/RTX 环形重传窗口（逐包重试上限 + 字节预算 + 过期升级）、PLI/FIR 最小间隔节流、headroom 门控 XOR-FEC（防 FEC 自拥塞）、码率驱动 ABR（取代 v7 帧率步进近似）——对标 UU 的 GoogCC + NACK/RTX/FEC 家族 + PLI/FIR 计数面。
- **零信任企业安全（`packages/server/src/v8-zero-trust.ts`，竞品普查全场唯一）**：
  - **免费内含 RFC 6238 TOTP 2FA**（6 位 / 30 秒 + 一次性恢复码 + 可吊销哈希会话 + 登录锁定）——RustDesk 将 TOTP 置于 Pro 独占档、Parsec/AnyDesk 仅企业档，YoYo 全档位内含。
  - **Zero-Knowledge E2EE + HKDF 逐会话 Rekey**：ECDH P-256 + SHA-256 KDF + AES-256-GCM 起步，叠加 `deriveEpochKey` HKDF-SHA256 逐 epoch 轮换（`e2ee.rekey{epoch,saltHex,hkdfInfo}` → `e2ee.rekey.ack` 宽限窗销毁旧钥）与认证 hello；中转服务器零知识不见明文。
  - **Hash-Chained Audit Log**：每条审计携带 `prevHash` + 自身 SHA-256，断裂即检出；Ed25519 签名检查点封段，JSON/CSV 导出，`auditor` 只读角色。Hash-chain 防篡改审计与周期 rekey 无一家竞品作为头条功能交付（`re-deep-audit-v8.md` §2 判读）。
  - **CIDR Allowlist + geo + 设备信任三信号策略引擎**：`ipInCidr` 网段判定 + 区域 + 设备信任级合成为一条决策；仅可信代理才信任转发头，修复 v7「限速 IP 可经 XFF 伪造」缺口（超越 AnyDesk 单维 ACL 长板）。
  - **动态会话水印**（`security.watermark.config`）：用户名·设备·会话短号·IP·时钟斜纹叠加（10 秒漂移、`strict` 策略需 ack）；发布卫生目标超越 UU：`/FORCEINTEGRITY` 开启 + PDB 路径剥离 + 安装树曝光审计 = 0（UU 4.50 现存 PDB 路径泄漏 low）。
- **9-Digit Guest Quick-Assist**（[`v8-guest-assist.ts`](packages/server/src/v8-guest-assist.ts)，对标 UU 报告 07 四平面）：
  - 持久 **9 位稳定设备码**（`### ### ###` 展示）+ 临时 PIN 轮换枚举（每次远控后/每小时/12h/24h 节律照搬 [OBSERVED]）+ 可选自定义 PIN（8–16 位字母数字，原型源自 REA 证据）× `verifyPolicy` 双轴（`by_code | by_confirmation | both`）× `controlMode∈{view,control,disabled}` 确认倒计时清扫；零账号 `/join` 浏览器深链与二维码邀请文本。访客主体在 UU 仅 Windows 客户端、观看模式被会员门权益化——YoYo 浏览器零账号直达为超越项。
- **Dual-Pane Parallel File Manager**（[`v8-file-manager.ts`](packages/agent/src/v8-file-manager.ts)，对标 UU 的 protobuf `rpc_file_transfer.proto` 契约形状）：
  - 远程 CRUD 全集 `fs.list/stat/mkdir/rename/delete/exists/dirSize`；计划→预检→执行的文件夹清单传输；256 KiB 多流并行块（`parallelStreams∈[1,16]`）+ 位图 ACK 选择性重传 + 逐块 CRC + 整文件 SHA-256 终验 + 检查点元数据 delta 续传（源变更守卫）；令牌桶限速（`maxBytesPerSec`，0=不限）；冲突策略 `overwrite|skip|rename|resume`；双窗格文件管理器 UI + 任务中心。沙箱 + 防符号链接逃逸守卫继承发扬；aria2 仅作可选 HTTP 加速，绝不进入对等传输路径（UU 的 aria2c 实为插件下载子进程）。
- **tmux Split-Pane Terminal Mux**（[`v8-pty-mux.ts`](packages/agent/src/v8-pty-mux.ts)，对标 UU `uuyc-mux`=psmux 3.4.0 + `conpty_bridge`）：
  - node-pty 真 PTY 内核 + 布局树 mux（tmux 子集加性协议：`pty.window.new/close`、`pty.pane.split/close/focus`、`pty.layout.sync`、`pty.capture`）；行历史、多客户端只读旁观、warm pool、断连重连回放、属主校验（补 v7 缺口）；控制器为 xterm.js 标签/竖横分屏工作台。
- **4-Mode Input & Hardware Cursor**（[`v8-cursor-input.ts`](packages/agent/src/v8-cursor-input.ts)，对标报告 04/09）：
  - 四模式 HUD（`pad_touch` / `virtual_mouse` / `simulate_mouse` / `smart_mouse`，能力名锚定 UU 版本门控事实，转移条件自研）+ `CURSOR_SHAPE(11)` 形状字典（`shapeId` 缓存去重、`rgba/deflate-rgba/hidden/system` 四格式、热点坐标、`cursor.shape.meta` 控制面镜像）+ 触控板/手势/旋转/软键盘/PiP/缩放平移全平价，并补齐 UU 无障碍阴性面（操作指引 + 无障碍）。
- **Bidirectional Mic/Audio Mixer + EDID/HDR**（[`v8-audio-edid-hw.ts`](packages/agent/src/v8-audio-edid-hw.ts)，对标报告 06）：
  - 系统音频（`AUDIO_OPUS=5`）与控制器麦克风（`AUDIO_MIC_OPUS=13`）双向混音：双向增益/静音、AEC 标志、能量 VAD + hangover 平滑、远端麦说话时系统回环 ducking、抖动/丢包统计；`audio.mic.state` / `audio.mixer.set` 控制面完备。
  - `EdidDisplayProfileManager`：真实 128 B VESA EDID 1.4 生成器（校验和自洽）+ CVT-RB modeline + CTA-861 HDR 扩展块，命名档位（`1080p60/1440p120/4k60/4k120-hdr/ultrawide/custom`）+ apply/revert 安全状态机（失败保旧档）；`PeripheralRedirectBroker` 为政策门控纯绿地协议（VID:PID 默认拒绝、大容量存储默认阻断，UU 无此驱动对标，不冒充对标）。
- **Seamless RemoteApp + Multi-Device Fleet Wall**（[`v8-remoteapp-fleet.ts`](packages/server/src/v8-remoteapp-fleet.ts)，对标报告 11）：
  - RemoteApp 域模型：会话内扫描→钉选区→一键启动→聚焦（`app.catalog.query/report`、`app.pin`、`app.launch`、`app.action`，同意门控白名单）——Seamless 应用级远控，竞品皆整屏远控。
  - 🚀 **Fleet Wall 原创超越**（UU 4.50 阴性 [OBSERVED]：无多设备墙/广播/舰队作业）：只读缩略图墙（`1/4/9/16/flex` 布局）→ 点击瓷砖提升焦点 + `fleet.broadcast.input` 单操作者多设备广播 + `fleet.job.dispatch/status` 批量作业账本（幂等键、逐设备结果、重试、`≤512` 设备）。
- **Visual Keymapping Studio v2**（[`v8-keymap-studio.js`](apps/controller/v8-keymap-studio.js)，对标报告 09 VKPlan schema）：
  - 可视化叠加编辑器：`single_key` / `direction_swipehold` / `directional_mouse_scroll` / `macro_sequence`（≤256 步）/ `radial_wheel`（轮盘菜单，v8 原创）+ `keymap.profile.sync` 单调修订号 + `keymap.share.code` JSON 分享码 + 官方方案库订阅面；四模式 HUD 与之联动。
- **Remote Task Manager**（[`v8-host-daemon.ts`](packages/agent/src/v8-host-daemon.ts)，对标报告 05）：`proc.list.req/res` 进程枚举（`≤4096`）+ `proc.kill`（信号 `TERM|KILL|INT|HUP`），守护进程判定拒绝杀 PID ≤1 / 自 PID / `yoyo-hostd·agent·healthd` PID 与受保护系统进程，特权 kill 经 consent + 审计；三进程监督拓扑 `yoyo-hostd + yoyo-agent + yoyo-healthd`（退避重启 + 崩溃熔断冷却、HMAC 回环健康 RPC、脱敏 Crashpad 式报告器、`SessionBroker` 诚实 SAS 能力上报、从不伪造安全注意序列）。
- **Zero-Dep `yoyo-cli` 自动化前门**（[`packages/cli`](packages/cli)，对标报告 01 `uuyc-cli.exe`）：
  - UU 全树镜像（`version/status/echo`、`device *`、`assist *`、`term/lterm`、`input-diag` 等价面）+ 🚀 超越项：`term exec` 无头一次性执行、`device wol`、`file/tunnel` 动词、`fleet {broadcast,job}`、`security {totp-setup,audit-export}`、零守护 server-URL 模式。
  - **公开退出码契约 0–8**（填补 UU 数值码 [UNKNOWN] 空白）：`0 成功 · 1 通用失败 · 2 用法 · 3 服务未运行 · 4 超时 · 5 未鉴权 · 6 验证码/凭据失败 · 7 远端线缆 · 8 不存在/冲突`；`--json` 信封 `{success,timestamp,data|error}` 全动词可达（含 `version --json`，UU 拒绝此组合）；密钥经 `--token-stdin/--code-stdin/$YOYO_TOKEN`，永不进 argv。详见 [`docs/protocol-spec.md`](docs/protocol-spec.md) §6.4。
- **Extensible Signed Plugin SDK**（[`v8-plugin-sdk.ts`](packages/agent/src/v8-plugin-sdk.ts)，对标报告 10，加固其弱点）：
  - 声明式签名 `PluginManifest`（SHA-256 内容摘要 + Ed25519/HMAC-SHA256 签名，**fail-closed**）+ 权限沙箱（`session:read` 等逐调用门控）+ 钩子错误隔离（达阈值自动隔离，宿主不崩）+ 运行时注册/启停/卸载/命令分发；`YoYoBridge` 类型化 RPC（origin 白名单 + CSPRNG ID，弃 UU `'*'` postMessage + `Math.random` 两宗罪）；签名清单增量更新器（Ed25519 清单 + 块 SHA-256，3 次失败配额熔断 + 原子暂存 + 回滚，弃 UU MD5 全量升级）；干净卸载伴侣。

---

## 竞品全面对比矩阵

> 证据等级（见 [`re-deep-audit-v8.md`](docs/re-deep-audit-v8.md) §2/§4）：UU 行为 REA [OBSERVED]（84 `evidence_id`，29 工件）；RustDesk/Parsec/Sunshine+Moonlight/AnyDesk/ToDesk 行为公开厂商文档归纳；YoYoRemote v8 列为交付规格，🚀 表示该行标杆或超越位。[UNKNOWN] 处为既定证据边界，不猜测回填。

| 能力维度 | **YoYoRemote v8** | 网易 UU Remote 4.50 | RustDesk OSS → Pro | Parsec | Sunshine+Moonlight | AnyDesk | ToDesk |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **媒体编解码（H.264/HEVC/AV1 硬编）** | 🚀 WebCodecs 矩阵联合协商 + 软兜底阶梯 + 独立探测探针 | ✅ NVENC/QSV/AMF/D3D11+OpenH264 | ✅ H.264/HEVC（随平台） | ✅ 低延迟编解码栈 | ✅ NVENC/QSV/AMF/VA-API 全矩阵 | ✅ 自研编解码 | ✅ 硬编为主 |
| **HDR / 10-bit / 4:4:4** | 🚀 声明协商 + 阶梯降级 + EDID/CTA-861 管理 | ✅ scRGB→P010 10-bit；444 在策略面 | ⚠️ 随编解码实现 | ⚠️ 色彩深度随客户端 | ⚠️ HDR 有、444 非主线 | ⚠️ 画质档位 | ⚠️ 画质档位 |
| **传输可靠性（FEC/NACK/PLI/RTT 拥塞）** | 🚀 v8 RL 层：headroom 门控 XOR-FEC + NACK/RTX 环 + PLI/FIR 节流 | ✅ GoogCC+NACK/RTX/FEC 家族+PLI/FIR | ⚠️ 自研传输，无公开 FEC 细节 | ✅ 内核级可靠性栈 | ❌ 无（裸 RTP + 关键帧节律） | ⚠️ 闭源传输 | ⚠️ 闭源传输 |
| **硬件光标形状通道** | 🚀 `CURSOR_SHAPE` 帧（shape-id 字典缓存 + 系统光标格式） | ✅ GPU 融帧+形状通道+NvAPI 光标 | ⚠️ 远程光标渲染 | ✅ 低延迟光标模式 | ⚠️ 系统光标捕获 | ⚠️ 远程光标 | ⚠️ 远程光标 |
| **虚拟显示/虚拟音频（内核）** | 🚀 Win KMDF/IddCx + Linux PipeWire/uinput 路径 | ✅ IddCx+nevaudio 双端点卡 | ⚠️ 虚拟显示驱动（Pro 侧） | ❌ 无虚拟显示倡导 | ❌ dummy-plug 等 OS 技巧 | ⚠️ 显示驱动随版本 | ⚠️ 显示驱动随版本 |
| **远程终端多路复用（tmux 级）** | 🚀 布局树 + 分屏 + 跨断连重连回放 | ✅ psmux+conpty_bridge | ❌ 仅单终端 | ❌ | ❌ | ⚠️ 命令行会话（企业） | ⚠️ 终端功能随版本 |
| **双窗格文件管理器（续传/并行/冲突）** | 🚀 多流块 + bitmap ack + delta 续传 + 限速 + 冲突策略 | ✅ proto 栈 + temp/meta 续传 + 双窗格 | ⚠️ 基础传文件 | ❌ 非主线 | ❌ | ✅ 企业文件管理 | ✅ 文件传输 |
| **访客零账号协助（9 位设备码）** | 🚀 9 位码 + PIN 矩阵 + 链接/二维码 + 倒计时，浏览器直达 | ⚠️ 设备ID+验证码（强）；访客主体仅 Win、会员门观看模式 | ⚠️ ID + 一次性密码模型 | ❌ 需账号 | ❌ 配对 PIN（自托管） | ⚠️ 设备 ID+密码 | ⚠️ 设备码+临时密码 |
| **Seamless RemoteApp（应用级远控）** | 🚀 目录+钉选+启动聚焦 | ✅ QuickLaunch+MuMu 双面 | ❌ 整屏远控 | ❌ 整屏远控 | ❌ 整屏串流 | ❌ 整屏远控 | ❌ 整屏远控 |
| **多设备墙/广播/批量作业（Fleet Wall）** | 🚀 缩略图墙 + 广播输入 + jobs 账本 | ❌ 无（阴性 [OBSERVED]） | ⚠️ 多窗口，无舰队墙 | ⚠️ Teams 设备管理 | ❌ 单主机模型 | ⚠️ 地址簿+批量部署（无广播墙） | ⚠️ 设备列表，无广播舰队 |
| **Visual Keymapping Studio（四模式 HUD）** | 🚀 可视工作室 + 宏/摇杆/轮盘 + JSON 分享码 | ✅ 四模式能力 + VKPlan 云 + 官方方案 | ❌ 键映射非主线 | ⚠️ 移动端触控 | ⚠️ Moonlight 触控/手柄 | ⚠️ 移动端基础控制 | ⚠️ 移动端键鼠映射 |
| **双向麦克风/音频混音器** | 🚀 系统音频+麦克风双路入混 + AEC/VAD/ducking | ✅ Nevaudio 双端点卡（线缆 [UNKNOWN]） | ⚠️ 音频随版本 | ⚠️ 语音/音频面 | ⚠️ 系统音频为主 | ⚠️ 音频面 | ⚠️ 音频面 |
| **Zero-Dep `yoyo-cli`（--json + 退出码契约）** | 🚀 全动词 + 无头 `term exec` + 文档化退出码 0–8 | ✅ `uuyc-cli` 全树（数值码 [UNKNOWN]） | ⚠️ `--server` 等参数面 | ❌ | ⚠️ `sunshine` 配置面 | ⚠️ 命令行接口有限 | ⚠️ 命令行接口有限 |
| **插件生态/签名增量更新** | 🚀 Bridge 加固 + Plugin SDK/Hook + 签名增量（弃 MD5） | ⚠️ 有插件/API 与全量升级（MD5、无增量） | ⚠️ 插件面有限 | ❌ | ⚠️ Sunshine 插件生态（社区） | ❌ | ❌ |
| **Zero-Knowledge E2EE + HKDF Rekey** | 🚀 HKDF 逐会话 rekey（epoch 递进）+ 认证 hello | ❓ 算法/密钥交换 [UNKNOWN] | ✅ NaCl E2EE（无周期 rekey 公开） | ✅ AES/TLS 级 P2P 加密 | ❌ 长期配对证书（妥协即持久信任） | ✅ TLS/E2EE 宣称 | ⚠️ 传输加密宣称 |
| **Free RFC 6238 TOTP 2FA（核心内含）** | 🚀 全档位内含 TOTP + 恢复码 + 可吊销会话 | ⚠️ 网易账号 OTP（企业强制度 [UNKNOWN]） | ⚠️ **Pro 独占**（OSS 无） | ✅ Teams/Ent 含 | ❌ | ✅ Ent 含 | ⚠️ 账号安全随版本 |
| **Hash-Chained Audit Log（防篡改签名导出）** | 🚀 全场唯一公开宣称级：哈希链 + Ed25519 检查点 + JSON/CSV 导出 | ❓ 日志宣称；防篡改 [UNKNOWN] | ⚠️ 连接/文件日志（**Pro**）；无密码学防篡改 | ✅ Teams/Ent 活动日志；无哈希链 | ❌ 本地日志 | ✅ 会话/审计报告；SIEM 导出≠防篡改 | ⚠️ 企业审计面 |
| **CIDR Allowlist + geo/设备信任** | 🚀 CIDR+geo+设备三信号一策略 + 可信代理修复 | ❓ 账号设备绑定；CIDR [UNKNOWN] | ⚠️ ACL/地址簿（Pro），无 CIDR+geo 引擎公开 | ⚠️ RBAC 机器权限 | ❌ | ✅ ACL+IP 白名单（其长板） | ⚠️ 企业策略面 |
| **会话水印/防泄漏** | 🚀 动态叠加（用户名·设备·会话·IP·时钟，10s 漂移） | ⚠️ 企业宣称水印；4.50 二进制未证实 | ❌ | ❌ | ❌ | ⚠️ 录制/报告为主 | ⚠️ 企业功能面 |
| **Open 13-Frame YRP Protocol + Dissector** | 🚀 13 帧全规范 + Wireshark 级 CLI 解析器 | ❌ 私有闭源 | ⚠️ Protobuf | ❌ 私有派生 | ❌ 私有派生 | ❌ 私有闭源 | ❌ 私有闭源 |
| **完全开源可自托管** | ✅ MIT 全栈零原生依赖 + Docker/Systemd | ❌ 云绑定（网易 relay）[INFERRED] | ✅ `hbbs/hbbr` 完全自托管 | ⚠️ 云管 + 自有云主机 | ✅ 完全自托管（单主机） | ✅ On-Prem 选项 | ⚠️ 企业私有化面 |
| **浏览器零安装 + PWA 桌面端** | ✅ 纯原生零构建 + 独立 PWA（v8 工作室群增量挂载） | ❌ 79MB Qt+WebView2 | ⚠️ Web 版受限 | ❌ 需原生客户端 | ❌ 需原生客户端 | ⚠️ Web 客户端面 | ⚠️ Web 客户端面 |
| **1080p 静态/局部带宽压缩** | ✅ **−99.7% / −99.3% (2.75ms)**（SIMD 脏矩形实测） | ✅ 私有编码 | ✅ VP9/AV1 | ✅ 硬编 | ✅ 硬编 | ✅ 自研 | ✅ 自研 |
| **SSO/IdP** | ❓ v8 规划（OIDC 界面预留） | ❓ 企业面 [UNKNOWN] | ✅ LDAP/AD+OIDC（Pro） | ✅ Enterprise SSO | ❌ | ✅ SAML/OIDC | ⚠️ 企业版面 |
| **二进制发布卫生** | 🚀 目标超 UU：ForceIntegrity 开 + PDB 剥离 + 曝光 0 | ✅ 均匀 ASLR/NX/CFG-instr + 单 DigiCert 签名；⚠️ PDB 路径泄漏、ForceIntegrity 关 | ⚠️ OSS 构建可复现性随版本 | ❓ SaaS 客户端未审计 | ⚠️ 开源构建 | ❓ 未审计 | ❓ 未审计 |

> **判读**（`re-deep-audit-v8.md` §2）：哈希链审计与周期 rekey 无一家作为头条交付——v8 落地后为可宣称差异点；TOTP 在 RustDesk 被 Pro 墙、Parsec/AnyDesk 在企业档——核心内含 2FA 直接改写价格-合规曲线；IP 允许列表是 AnyDesk 企业长板，v8 以 CIDR+geo+设备三信号超越单维 ACL；UU 的二进制卫生是发布工程标杆（v8 在 ForceIntegrity/PDB 剥离三点反超）；Sunshine+Moonlight 的「便利配对无企业外围」为反面教材——YoYo 不以无保护配对换易用性宣称。

---

## 快速开始

### 本地极速运行（Node.js ≥ 22.6，零构建，仅 1 个运行时依赖 `ws`）

```bash
npm install

# 1. 启动服务器（推荐设置持久化目录与区域标识）
YOYO_DATA_DIR=./.data YOYO_REGION=local npm run server

# 2. 浏览器访问 http://localhost:8787/ 注册并登录（支持一键安装为桌面 PWA 或扫码登录）

# 3. 启动被控端 Agent（默认 SIMD 脏矩形，可切换 --codec h264，支持 --file-root / --allow-lan-tunnel）
npm run agent -- --server ws://localhost:8787 --user alice --pass secret --name my-desktop
```

### `yoyo-cli` Quickstart（零依赖自动化前门）

```bash
export YOYO_SERVER=http://127.0.0.1:8787
export YOYO_TOKEN=<your bearer token>          # 或经 --token-stdin 喂入，永不进 argv

npm run cli -- status --json                   # 服务诊断（health + metrics）
npm run cli -- device list --json              # 设备目录
npm run cli -- assist id                        # 本机协助设备 ID
npm run cli -- term -d <DEV> exec -- echo hello --json   # 无头一次性远端命令（UU 无此动词）
npm run cli -- fleet job -d <DEV> --job-type ping --json # 舰队批量作业派发
npm run cli -- security audit-export --format json --output audit.json --json  # 哈希链审计导出

# 脚本化约定：退出码 0 成功 · 2 用法 · 3 服务未运行 · 4 超时 · 5 未鉴权 · 6 验证码失败 · 7 远端线缆 · 8 不存在/冲突
# --json 信封恒为 {success,timestamp,data|error}；完整契约见 docs/protocol-spec.md §6.4
```

### 生产级 Docker Compose 一键部署

```bash
# 仅启动 YoYoRemote 服务（持久化卷 + /api/health 健康检查）
docker compose up -d

# 含 Prometheus 实时指标采集（抓取 /api/metrics?format=prometheus）
docker compose --profile observability up -d
```

---

## 全量验证与基准测试矩阵（v8 全栈，44 个测试文件）

```bash
npm test                # 全部单元/协议/策略/Fuzz安全/PTY复用/录制/图片剪贴板/中转池/批注/UX全家桶/跨平台OS/部署/PWA/UI/解析器 + v8 全栈测试（44 文件，~567 项断言组）
npm run e2e             # v1 端到端冒烟测试
npm run e2e:v2          # v2 全栈集成测试（持久化/REST/WoL/TileDiff/多屏/剪贴板/文件/PTY/多人/确认/E2EE/ABR）
npm run e2e:v3          # v3 全栈集成测试（H.264/Opus/真实TCP隧道/QoS根因/扫码登录/分组/偏好/云键位/测速）
npm run e2e:v4          # v4 全栈集成测试（跨断连PTY保活重放/编解码策略API/分级断连+锁屏/HTTP 429限流+Prometheus）
npm run e2e:v5          # v5 全栈集成测试（RelayPool选路/PNG图片剪贴板/上传暂停精确续传/实时.yrmrec录制+Dissector解析）
npm run e2e:v6          # v6 全栈集成测试（远程开关/冲突接管/scrypt解锁/超级屏/隐私屏保/多人批注/触控模式/取消定时关机/PWA）
npm run e2e:v8          # v8 全栈集成测试（编解码协商/FEC回路/双窗格文件/分屏终端/舰队墙/9位协助/零信任rekey/CLI —— Wave 2C 注册中）
npm run ui:test         # v1 Web 控制端 DOM 集成测试
npm run ui:test:v2      # v2 Web 控制端全模块测试（含真实 Web Crypto E2EE）
npm run ui:test:v3      # v3 Web 控制端全模块测试（隧道/键位/测速/扫码/QoS/编码切换）
npm run ui:test:v5      # v4/v5 Web 控制端全模块测试（策略卡片/录制/PTY复用/图片剪贴板/分级断连横幅）
npm run ui:test:v6      # v6 Web 控制端全模块测试（白板批注/超级屏/旋转/软键盘/触控板/解锁弹窗/取消关机/接管弹窗，0 JS 报错）
npm run ui:test:v8      # v8 Web 控制端工作室测试（双窗格/分屏终端/舰队墙/协助卡/键映射工作室 —— Wave 2C 注册中）
npm run test:v8:fuzz    # v8 安全模糊测试（帧解码/FEC 分组/光标形状/零信任策略边界 —— Wave 2C 注册中）
npm run cli -- --help   # yoyo-cli 帮助（命令树 + 退出码契约）
npm run test:reconnect  # Agent 断线指数退避自动重连测试
npm run bench           # 1080p 原始 RGBA vs SIMD Tile Diff 带宽与耗时基准压测
npm run dissect -- --hex <hex>  # YRP 全 13 帧类型二进制抓包解析 CLI
```

> `cli` / `e2e:v8` / `ui:test:v8` / `test:v8:fuzz` 四个脚本由 Wave 2C（`v8-wire-dissector-pkg`）统一注册进 `package.json`；本 README 按目标契约预写，注册合并时若脚本名微调以 `package.json` 为准。v8 单元测试已落盘 `test/v8-*.test.ts`（15 文件），可直接经 `npm test` 运行。

---

## 目录结构

```
yoyoremote/
├── apps/controller/          # 零构建 UU 4.50 Web/PWA 控制端 (index.html, style.css, v6-uu.css, manifest.json, sw.js, icon.svg,
│                             #   decoder.js, rtc.js, tools.js, v3-pro.js, v4-pro.js, v6-annotate.js, v6-uu-ux.js, app.js,
│                             #   v7-collab.js, v7-qos-relay.js, v7-replay-ui.js,
│                             #   v8-bridge.js, v8-file-manager.js, v8-terminal-mux.js, v8-fleet-wall.js, v8-guest-assist.js,
│                             #   v8-watermark.js, v8-keymap-studio.js, v8-pro-controls.js, v8-styles.css)
├── packages/
│   ├── protocol/             # YRP v1–v8 协议类型 + 32B 二进制帧（13 帧型）+ SIMD 脏矩形/分片/E2EE/隧道 + v7/v8 控制面 + 声明式 codec-policy.json
│   ├── server/               # 持久化 Store / Auth / SessionPolicyEngine / 滑动窗口限流 / 多节点 RelayPool / 多人房间 / WoL / REST + Prometheus / Hub
│   │                         #   + v8-zero-trust.ts（TOTP/CIDR/哈希链审计/rekey/水印）+ v8-guest-assist.ts + v8-remoteapp-fleet.ts
│   ├── agent/                # 采集 / TileDiff / H.264 / Opus / ABR / QoS / TCP隧道 / PtyMux / 录制器 / 隐私渲染器 / 超级屏 / 跨平台OS / 图片剪贴板 / 沙箱文件 / E2EE
│   │                         #   + v8-codec-fec.ts（协商/探测/NACK-RTX/FEC）+ v8-file-manager.ts + v8-pty-mux.ts + v8-cursor-input.ts
│   │                         #   + v8-audio-edid-hw.ts（混音器/EDID/外设经纪）+ v8-host-daemon.ts（监督者/任务管理器）+ v8-plugin-sdk.ts
│   └── cli/                  # yoyo-cli 零依赖自动化前门（index.ts + client.ts，--json 信封 + 退出码 0–8）
├── deploy/                   # Prometheus 采集配置 + 加固型 systemd 生产单元 (server / agent)
├── Dockerfile & docker-compose.yml  # 生产级容器化一键部署
├── scripts/                  # e2e (v1–v6，v8 注册中) / ui-test (v1–v6，v8 注册中) / reconnect / benchmark / yrp-dissector（13 帧）
├── test/                     # 44 组单元测试（~567 项断言组，含 15 个 v8-* 文件）
└── docs/
    ├── protocol-spec.md      # YRP v1–v8 开放协议完整规范（13 帧 + 46 v8 消息 + CLI 契约）
    ├── architecture-v2.md    # 架构基线与线协议契约
    ├── re-deep-audit-v8.md   # UU 远程 4.50 REA 深度审计（84 evidence_id × 29 工件）+ 竞品矩阵
    ├── re-deep-audit-v3.md   # UU 远程 4.50 REA 深度逆向能力矩阵审计（v3）
    └── uuremote-analysis.md  # UU 远程二进制证据分析报告
```
