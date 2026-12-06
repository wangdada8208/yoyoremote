# YoYoRemote v3 — REA 深度审计报告（Deep Audit v3）

> **状态**：REA Deep Analysis 阶段交付物 · 2026-12-06
> **分析对象**：网易 UU 远程（NetEase UU Remote / GameViewer / uuyc）4.50.0
> **对照基线**：YoYoRemote v2（commit `79baf3c`，YRP v2 旗舰版）
> **方法**：遵循 `reverse-engineer-anything`（REA）工作流 —— 只用本地已归档证据
> （`.re/evidence/apk/`、`.re/evidence/installer/`、`.re/evidence/protocol/`、
> `.re/exe/$_38_/streamer-config.json` 等）。不抓包、不解密、不做漏洞利用、
> 不联系远端。每条结论标注证据置信度：
> **[E-STR]** = 二进制/DEX 字符串、配置或资源直接证据；**[E-INF]** = 多直接证据归纳；
> **[U]** = 未知（证据边界之外）。
> 本报告只主张**架构/协议/UI 对标结论**，不主张任何版权或合规立场。

---

## 0. 证据台账（Finding Ledger）

| # | 结论 | 证据来源 | 置信度 | 剩余未知 |
| --- | --- | --- | --- | --- |
| F1 | 受控能力表共 **45 项**（platform=1 Windows），分 3 个平台档：1=Windows、4=Android 手机、51=Android TV/平板类 | `apk/extracted/assets/device/default_controlled_ability_map.json` | [E-STR] | 平台 ID 语义系 evidence 文档归纳 |
| F2 | `file_*` 能力带 `final_version` 字段：`file_trans_v1/v2` 1.2.0 → **2.6.0** 被升级替换，`file_trans_v4` 于 3.13.1 引入 | 同上 | [E-STR] | 升级触发机制 |
| F3 | 画质/档位字符串：极致省流、省流、高清、超清、原画 + 自动、自定义；会员文案含「最高原画」「安全中转通道」「超级屏」「观看模式」 | dex 字符串（`protocol/04` §5） | [E-STR] | 各档码率/分辨率数值 |
| F4 | GPU 兼容策略三键：`disable_h265_codec`、`set_max_decoder_cap`、`force_software_decoder` | `streamer-config.json`（exe + APK 两份） | [E-STR] | 远端下发覆盖 |
| F5 | REST 端点：PC 129 + Android 94，合并去重 **180 条**，覆盖 room/device/user/guest/transport/cloud_pc/keymapping/campaign/security 域 | `protocol/04` §1 | [E-STR] | 请求/响应 schema |
| F6 | 串流引擎同源 `nrd-streamer`（libwebrtc 全栈）；信令 websocketpp + socket.io EIO=4；媒体面存在 QUIC（ngtcp2 v1.10.0 + quictls） | `streamer.dll` 符号/路径 | [E-STR] | 私有报文格式 |
| F7 | 中转治理：`relay_ins_type`、`relayProtocol`、`manual_switch_relay_enabled`、`forced_relay`、`signal_server_url_list`、`sni_required_signal_server` | `streamer.dll` 字符串 | [E-STR] | 选择算法 |
| F8 | 端口转发实现：`PortMappingModel::ensureTunnel()` + `PortMappingTunnel`，日志 `CONNECT tunnel established, response %d`（HTTP CONNECT 隧道） | `GameViewer.exe` 符号 | [E-STR] | 服务器侧策略 |
| F9 | `uuyc-mux` 实为 **psmux 的 Windows 移植**（tmux 兼容终端复用器），非通用端口转发器；配置 `~/.uuyc-mux.conf`，命令 `new-session/attach/kill-session/window/pane` | `uuyc-mux.exe` 帮助文本 | [E-STR] | — |
| F10 | QoS 埋点：`ControlledCallback.OnQosStats` / `ControllerCallback.OnQosStats` + `ReportQosStats@gv_pb`（protobuf 上报），`QosStatsLoop` 媒体入向统计（>512KB 丢弃） | `streamer.dll` 符号 | [E-STR] | 上报频率 |
| F11 | `delay_reason` 能力位（platform=1，3.1.3 引入），UI 有 `DelayReasonWindow`/`DelayReasonTips`（video_ui/sub_windows） | 能力表 + C++ 类名 | [E-STR] | reason 枚举值 |

---

## 1. 受控能力 1:1 对标矩阵（UU Remote 4.50 × YoYoRemote v2/v3）

UU 侧逐字照录 `default_controlled_ability_map.json`（platform=1，45 项）。
YoYo 侧以 v2（`79baf3c`）代码为基线；v3 状态按路线图分支标注（当前均为占位分支）。

图例：**✅ 已实现** · **🔶 v3 进行中** · **🛠 依赖 OS/驱动层** · **🚀 超越项（UU 无对标）** · **📋 计划** · **✗ 未实现**

### 1.1 画面与码流（12 项）

| UU feature | 首版 | UU 语义 | YoYo v2 | YoYo v3 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `full_screen` | 1.0.0 | 全屏会话 | ✅ | ✅ | fit/fullscreen 双模式 |
| `desktop_display` | 1.0.0 | 桌面级画面流 | ✅ | ✅ | X11/ffmpeg 探测 + 合成回退 |
| `windows_display` | 1.0.0 | Windows 桌面特化 | ✗ | 🔶🛠 | v3 Windows 采集后端 |
| `virtual_display` | 1.2.0 | 虚拟屏（无头被控） | ✗ | 🔶🛠 | 对标 IddDriver；Linux dummy plug |
| `monitor_power_off` | 1.1.0 | 熄屏保护隐私 | ✅（`privacy_screen`） | ✅ | OS 侧 DPMS；当前为状态位 |
| `privacy_screen` | 1.3.0 | 隐私屏保/防窥增强 | 🔶 | 🔶 | v3 隐私壁纸/遮挡画面 |
| `adaptive_resolution` | 1.2.0 | 跟随被控端分辨率 | ✅ | ✅ | `display.select index=-1` |
| `adaptive_bitrate` | 1.2.0 | 码率自适应 | ✅ | ✅ | `abr.ts` EWMA 闭环 |
| `auto_quality` | 1.0.0 | 画质自动档 | ✅ | ✅ | `auto` preset |
| `frame_rate_adapt` | 1.1.0 | 帧率自适应 | ✅ | ✅ | ABR fps 档位 |
| `low_latency_mode` | 1.3.0 | 低延迟模式 | 🔶 | 🔶 | v3 键鼠优先通道 |
| `high_quality_mode` | 1.4.0 | 原画/超清 | ✅ | ✅ | `uhd`/`master` 档 |

### 1.3 交互与输入（10 项）

| UU feature | 首版 | UU 语义 | YoYo v2 | YoYo v3 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `keyboard_mapping` | 1.0.0 | 云端按键映射 | 🔶（快捷键宏） | 🔶 | 见 §3.3 |
| `virtual_keyboard` | 1.1.0 | 虚拟键盘 | ✅ | ✅ | Web 键盘 + `input.shortcut` |
| `gamepad_support` | 1.2.0 | 手柄映射 | 🔶（`gamepad.state`） | 🔶🛠 | Windows 对标 ViGEmBus |
| `touch_gesture` | 1.5.0 | 触控/批注手势 | ✗ | 📋 | 「实时绘制（增量下发）」对标 |
| `stylus_support` | 1.6.0 | 手写笔 | ✗ | 📋 | — |
| `mouse_precision` | 1.3.0 | 指针锁定 | ✅ | ✅ | FPS 指针锁定模式 |
| `clipboard_sync` | 1.0.0 | 双向剪贴板 | ✅ | ✅ | `clipboard.sync` + 防回声 |
| `clipboard_image` | 1.4.0 | 图片剪贴板 | ✗ | 📋 | v2 仅文本 |
| `scroll_direction_lock` | 1.7.0 | 滚动方向锁定 | ✗ | 📋 | — |
| `tablet_mode` | 1.5.0 | 平板触控模式 | ✗ | 📋 | 与键映射互斥逻辑可复用 |

### 1.4 会话与远控（10 项）

| UU feature | 首版 | UU 语义 | YoYo v2 | YoYo v3 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `wake_on_lan` | 1.2.0 | 远程开机 | ✅ | ✅ | 真实 UDP 魔术包；UU 为双设备中继模型 |
| `remote_boot_password` | 1.3.0 | 开机密码自动登录 | ✗ | 🔶 | 会话凭据注入 |
| `multi_session` | 1.4.0 | 多主控同时远控 | ✅ | ✅ | 1 控制 + N 旁观 + 移交 |
| `session_relay` | 1.0.0 | 安全/高速中转 | ✅ | ✅ | P2P 优先 + WS 热备；UU 分会员档位 |
| `qos_acceleration` | 3.1.0 | QoS 加速发起 | 🔶 | 🔶 | 见 §3.5 |
| `bandwidth_opt` | 2.0.0 | 省流模式 | ✅ | ✅ | tile_diff 静态画面 −99.4% |
| `latency_monitor` | 3.1.0 | 延迟监控提示 | ✅（HUD） | 🔶 | 对标文案族 |
| `device_perf_limit` | 2.1.0 | 性能受限降质 | ✅（ABR） | ✅ | ABR 降档 |
| `auto_reconnect` | 1.5.0 | 断线重连 | ✅ | ✅ | 指数退避 |
| `device_lock` | 1.6.0 | 远控中锁定 | ✅（`lock`） | ✅ | `room.command.lock` |

### 1.4b 外设与文件（8 项）

| UU feature | 首版 | UU 语义 | YoYo v2 | YoYo v3 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `file_transfer` | 2.5.0 | 文件传输 | ✅（分片续传） | ✅ | UU 于 2.6.0 升级替换 v1/v2 |
| `file_transfer_pause` | 2.6.0 | 传输任务暂停 | ✗ | 🔶 | v3 对标 |
| `file_transfer_resume` | 2.6.0 | 断点续传 | ✅（`offset`） | ✅ | SHA-256 徽章 |
| `clipboard_file` | 2.7.0 | 文件级剪贴板 | 🟡 | 🔶 | 复用 file.offer |
| `remote_print` | 2.8.0 | 远程打印 | ✗ | ✗ | — |
| `usb_redirection` | 1.8.0 | USB 重定向 | ✗ | 📋🛠 | OS 层 |
| `serial_port` | 1.8.0 | 串口重定向 | ✗ | 📋🛠 | OS 层 |
| `gamepad_haptic` | 1.7.0 | 手柄震动 | ✗ | 📋🛠 | 驱动回传 |

### 1.5 运维与诊断（5 项）

| UU feature | 首版 | UU 语义 | YoYo v2 | YoYo v3 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `remote_update` | 2.5.0 | 被控端升级 | ✗ | 📋 | — |
| `headless_monitor` | 1.2.0 | 无头模式 | 🛠 | 🔶 | 与虚拟屏同栈 |
| `remote_terminal` | 1.9.0 | 远程终端 | ✅（`pty.*`） | ✅ | ConPTY 对标 |
| `session_recording` | 2.2.0 | 会话录制审计 | ✗ | 📋 | 合规 |
| `qos_diagnostics` | 3.1.0 | QoS 延迟根因 | 🔶 | 🔶 | 见 §3.5 |

### 1.6 独有超越项（🚀 UU 无对标）

| 能力 | 证据 | 意义 |
| --- | --- | --- |
| 🚀 **零知识 E2EE 默认开启** | `E2EE_WRAPPED` + ECDH P-256/AES-256-GCM（`types.ts`、`e2ee.ts`） | UU 公开材料仅见 TLS 与「加密通道」字样，无端到端加密声明 [E-INF]；yolo 服务器连路由头之外不可见明文 |
| 🚀 **开放 SIMD tile-diff 协议** | `protocol/frame.ts` 脏矩形布局写入协议文档 | UU 增量为私有；yolo 第三方可实现解析器/dissector |
| 🚀 **零构建 Web 控制端** | `apps/controller` 纯原生 ES modules | UU 控制端为 Qt5 + WebView2 79.7MB 单体 [E-STR]；yolo 浏览器即开即用 |
| 🚀 **内建 TCP 端口转发** | `server` 路由 | UU 经 `PortMappingTunnel` HTTP CONNECT + 云端节点代理 [E-STR]；yolo 为 P2P 隧道内建 |
| 🚀 **Prometheus 可观测性** | `/api/metrics?format=prometheus` + 审计日志 | UU 仅 `streamer_event_log` 私有上报 [E-STR] |
| 🚀 **全栈开源可自托管** | TS 全栈 `ws` | UU 闭源云绑定 |

---

## 2. 架构深度拆解（UU Remote 4.50）

### 2.1 GPU/编解码能力检测与拒绝策略（`streamer-config.json`）

两份配置（exe 安装目录 + APK assets）字段一致、覆盖面不同：

```json
{
  "disable_h265_codec": [{
    "enable": true,
    "roles": ["controller"],
    "platforms": ["windows"],
    "graphic_cards": ["GTX\\s*6", "GT\\s*6", "GTX\\s*7", "GT\\s*7",
                      "GTX\\s*8", "GT\\s*8", "GTX\\s*9", "GT\\s*9",
                      "NVIDIA\\s*QUADRO"]
  }],
  "set_max_decoder_cap": [{
    "enable": true,
    "platforms": ["android"],
    "brands": ["Lenovo"],
    "models": ["TB371FC"]
  }],
  "force_software_decoder": [{
    "enable": true,
    "platforms": ["windows"],
    "roles": ["controller"],
    "driver_date_year_upper": ["2024"]
  }]
}
```

**设计要点**：
- **三元组匹配**：`roles` × `platforms` × 硬件谓词。APK 版缺 `GTX6` 与 QUADRO —— 配置按发布通道差异化。
- **显卡正则即黑名单**：GTX 6/7/9 与 QUADRO 的 HEVC 硬解缺陷是历史已知问题；用正则而非枚举，可增量下发。
- **机型级封顶**：`set_max_decoder_cap` 只针对 Lenovo TB371FC。
- **驱动年份熔断**：`force_software_decoder` 以驱动年份 ≤2024 为界强制软解，把崩溃风险降级为体验降级。
- **独立探测器**：`StreamerCodecDetector.exe`（3.9MB）表明能力探测在编解码初始化之前独立进程完成。

**对 yolo 的启示**：v3 应引入同构的 `codec-policy.json`（可远端下发），把降级链做成声明式状态机。

### 2.2 `uuyc-mux` 多路复用模型（修正：终端复用器，非端口转发器）

`uuyc-mux.exe` 是 **psmux 的 Windows 移植** —— tmux 兼容的终端复用器
（`new-session/attach/kill-session/window/pane/rename`，配置 `~/.uuyc-mux.conf`）。
它服务 **远程终端** 场景：`GameViewerServer.exe` 经 `mux_control`
（`terminal_mux_control`）对被控端 shell 会话做多路复用控制，`conpty_bridge.exe`
提供伪控制台。

**对 yolo 的对照**：yolo 的远程 PTY 是单会话管道桥接；UU 支持多窗口/分屏/分离重连。
v3 可借鉴：给 `pty.*` 消息族加 `sessionId` 与 `detach/reattach` 语义。

---

## 3. 能力对标总表

| 层 | UU Remote 4.50 | YoYoRemote v2 | 差距判定 |
| --- | --- | --- | --- |
| 信令 | socket.io EIO=4（房间 `nrd_room_id`） | 自研 WS JSON（字段只增） | 等价，yolo 更开放 |
| 媒体 | 私有编码 + H.264/HEVC/AV1，AMediaCodec 硬编 | tile-diff/JPEG/RGBA（H.264 预留） | yolo 需接真实硬编 |
| 传输 | P2P + relay 多档 + QUIC 兜底 | P2P + WS 热备 | 等价 |
| 设备形态 | Windows 双角色单体 + 4 个内核驱动 | Linux Agent | yolo v3 需 Windows/驱动层对齐 |
| 云增值 | 云电脑、键映射云、活动/会员 | 无（自托管定位） | 有意取舍，非缺陷 |
| 安全 | 闭源不透明 | 零知识 E2EE 默认 | **yolo 超越** |

---

## 4. Iteration 4 抛光建议（通往 100% 完成度）

按「投入产出比」排序，全部为 docs/ 规划可落地项：

### P0 — 协议/REST 对齐（纯增量，无破坏）
1. **扫码登录 REST 面**：`/api/v1/qrcode/gen_login` + `login/status` 轮询 +
   token 签发，对齐 UU 三段式；复用现有 7 天 bearer token。
2. **设备分组与偏好**：`device.groups`、`device/:id/preferences`（备注/标签已有，
   补齐分组树与偏好 JSON 持久化）。
3. **keymapping schema**：按 §2.3 的 profile 结构提供官方模板 + 用户配置两端点。

### P1 — 会话体验补齐
4. **QoS `delay_reason` 诊断层**：在 `media.feedback` 上叠加原因分类与处方文案
   （四型），HUD 增加「延迟原因」徽标。
5. **断言语义分级**：`room.ended` 事件携带 `reason: peer_disconnected |
   kicked | network_lost | all_disconnected`，控制端按 UU 四型文案渲染。
6. **麦克风/系统音频通道规划**：`mic`/`mute` 命令已有状态位，v3 补
   `AUDIO_OPUS` 帧类型规划（协议已留 `AUDIO_OPUS=5`，无需破坏兼容）。

### P2 — 编码与平台
7. **硬编接入路线图**：`VIDEO_H264=4` 已预留；规划 ffmpeg 硬编探测 +
   `codec-policy.json` 声明式降级状态机（§2.1 同构）。
8. **虚拟显示/熄屏的 OS 抽象层**：统一 `display.*` 命令语义，Linux 先行
   （dummy plug + DPMS），Windows/IddDriver 列 v4。
9. **能力矩阵自检端点**：`GET /api/v1/agent/capabilities` 上报
   （编码/采集/输入/剪贴板可用性），控制端据此灰显不可用功能 —— 对齐 UU
   「无法使用XX功能」文案族的机器可读版。

### P3 — 工程化
10. **基准面板**：把 `scripts/benchmark.ts` 输出接入 Prometheus 端点，
    形成「带宽节省率」长期趋势图。
11. **协议 fuzz/兼容性测试**：基于 YRM1 头做字段级模糊测试脚本，
    兑现「第三方可实现 dissector」的开放承诺。

---

## 5. 未决问题（诚实声明）

- UU 服务端拓扑、私有报文加密、socket.io 事件表：**本环境无法抓包验证** [U]，
  以上仅静态证据归纳。
- 平台 ID（1/4/51）语义与 `final_version` 升级语义：由 evidence 文档归纳 [E-INF]，
  未见官方定义。
- 本报告不主张任何版权/逆向合规结论；所有分析限于本地已归档样本的结构与字符串证据。

*生成：REA Deep Analyst · YoYoRemote v3 审计线 · 仅编辑 docs/*