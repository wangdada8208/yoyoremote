<img src="assets/icon.svg" width="64" height="64" alt="">

# YoYoRemote（v6 UU 4.50 全特性对标旗舰版）

> **免费开源、默认零知识端到端加密、零构建浏览器 / PWA 直连的高性能远程桌面平台** —— 基于对网易 **UU 远程 4.50** 技术架构的深度逆向分析（Clean-Room REA）与 6 轮蜂群并发迭代，在 **功能体验 1:1 对标 UU 远程** 的基础上，以完全开放的 YRP v1–v6 协议、默认零知识 E2EE、SIMD 脏矩形压缩、跨平台 OS 适配器、内置 TCP 隧道、持久化 PTY 复用与生产级一键部署全面领先。

---

## 实测性能基准（1920×1080，60 帧实测 `npm run bench`）

| 1080p 场景 | 原始 RGBA | YRP 脏矩形 + Deflate | 带宽节省率 | 中位编码 | 中位解码 | 端到端编解码 |
| --- | --- | --- | --- | --- | --- | --- |
| **静态桌面（Static）** | 580.61 MB | **1.77 MB** | **−99.7%** | **0.98 ms** | **0.00 ms** | **0.98 ms** |
| **局部更新（Partial）** | 580.61 MB | **3.85 MB** | **−99.3%** | **2.46 ms** | **0.29 ms** | **2.75 ms** |
| **全屏运动（Full Motion）** | 580.61 MB | **124.97 MB** | **−78.5%** | 118.83 ms | 17.52 ms | 136.35 ms |

---

## v6 核心能力全景（UU 远程 4.50 1:1 全特性对标）

- **开放二进制与控制协议（`packages/protocol` — YRP v1–v6）**：
  - 100% 向后兼容的 32 字节大端 `YRM1` 帧头，覆盖全部 8 种媒体/数据帧：`VIDEO_RGBA`、`VIDEO_TILE_DIFF`（64×64 SIMD 分带跳过脏矩形）、`VIDEO_JPEG`、`VIDEO_H264`（Annex-B）、`AUDIO_OPUS`、`FILE_CHUNK`（64 位大文件偏移 + SHA-256）、`E2EE_WRAPPED`、`TUNNEL_DATA`。
  - **17 个 v6 UU 级控制消息**（[`v6-types.ts`](packages/protocol/src/v6-types.ts)）：实时/延迟白板批注（`annotate.*`）、超级屏虚拟显示器（`display.virtual*`）、隐私屏保与被控静音（`privacy.config`）、文件暂停/续传（`file.pause/resume/status`）、图片剪贴板（`clipboard.image`）、会话录制（`record.*`）、触控手势与输入模式（`input.touch` / `input.mode`）、开机密码解锁（`host.unlock*`）、取消定时关机（`power.cancel`）。
  - **声明式三元组编解码降级引擎**（[`codec-policy.json`](packages/protocol/src/codec-policy.json) + [`codec-policy.ts`](packages/protocol/src/codec-policy.ts)，对标 UU `streamer-config.json` GPU 正则黑名单 / 机型封顶 / 驱动年份熔断）+ **8 级规范化断连语义** + **Wireshark 级 CLI 抓包解析器**（[`scripts/yrp-dissector.ts`](scripts/yrp-dissector.ts)）。
- **默认零知识端到端加密（E2EE）**：
  - 浏览器 Web Crypto API 与 Node Agent 之间自动完成 **ECDH P-256 (SPKI) + SHA-256 KDF + AES-256-GCM** 握手，中转服务器零知识不可见明文。
- **企业级自托管服务器（`packages/server`）**：
  - **UU 会话安全与接管策略引擎**（[`session-policy.ts`](packages/server/src/session-policy.ts)）：每设备允许被控总开关（`REMOTE_DISABLED`）、被控中冲突门控与一键强制接管（`DEVICE_BUSY` / `TAKEOVER_DENIED`）、`scryptSync` + 16B 随机盐开机解锁密码（绝不存明文，常数时间比对 + 5 次错误 60s 临时锁定）、定时电源排程与一键取消（`已取消定时关机`）。
  - **原子 JSON 持久化**（`YOYO_DATA_DIR`）+ **多节点中转池选择器**（[`relay-selector.ts`](packages/server/src/relay-selector.ts)，EWMA RTT + 负载感知 + 熔断自动恢复）+ **滑动窗口限流防护**（[`ratelimit.ts`](packages/server/src/ratelimit.ts)，HTTP `429` + `Retry-After`）+ **断连自动锁屏（`disconnectLock`）** + **Prometheus 指标导出**（`/api/metrics?format=prometheus`）。
- **旗舰跨平台被控端引擎（`packages/agent`）**：
  - **隐私屏保实时渲染器**（[`privacy-renderer.ts`](packages/agent/src/privacy-renderer.ts)）与 **超级屏虚拟显示器管理器**（[`virtual-display.ts`](packages/agent/src/virtual-display.ts)，支持 `1080p60` / `1440p120` / `4k60` / 自定义尺寸 + 物理屏 DPMS 熄屏与自动恢复）。
  - **跨平台 OS 原生控制适配器**（[`platform-os.ts`](packages/agent/src/platform-os.ts)）：Linux / Windows / macOS 统一采集、锁屏、DPMS 开关、被控端静音与会话结束自动恢复音频、定时关机/重启/睡眠及取消。
  - 实时多编码切换（`tile` / `h264` ffmpeg libx264·NVENC·VAAPI / `rgba`）+ 自定义 FPS(1–144) 与码率 + `auto`（ABR 自适应闭环）+ 35+ 项受控能力自检上报 + **内置 TCP 端口转发隧道**（[`tunnel.ts`](packages/agent/src/tunnel.ts)）+ **持久化可分离 PTY 终端复用器**（[`pty-mux.ts`](packages/agent/src/pty-mux.ts)，64 KiB 环形回卷缓冲）+ **`.yrmrec` 二进制会话录制器**（[`recorder.ts`](packages/agent/src/recorder.ts)）+ **沙箱断点续传文件传输**（[`files.ts`](packages/agent/src/files.ts)，防符号链接逃逸 + 暂停/精确偏移续传）+ **文本/PNG/JPEG/WebP 双向图片剪贴板**（[`clipboard.ts`](packages/agent/src/clipboard.ts)）+ **QoS 根因诊断**（[`qos.ts`](packages/agent/src/qos.ts)）+ **Opus 音频流**（[`audio.ts`](packages/agent/src/audio.ts)）。
- **零构建 UU 4.50 视觉旗舰 Web / PWA 控制端（`apps/controller`）**：
  - **UU 4.50 毛玻璃深色皮肤与桌面/移动独立 PWA**（[`v6-uu.css`](apps/controller/v6-uu.css) + [`manifest.json`](apps/controller/manifest.json) + [`sw.js`](apps/controller/sw.js)），浏览器直连即可「安装到桌面」。
  - **实时/延迟批注白板引擎**（[`v6-annotate.js`](apps/controller/v6-annotate.js)）：支持实时增量下发与延迟整笔下发、5 色画笔、3 档粗细、单笔撤销、清空、多观众实时白板同步。
  - **UU 标志性交互全家桶**（[`v6-uu-ux.js`](apps/controller/v6-uu-ux.js)）：悬浮胶囊工具栏（自动折叠/展开）、全功能虚拟软键盘（`Esc/F1–F12/QWERTY` + 粘滞 `Ctrl/Shift/Alt/Meta`）、触控板与手势（含 UU 键鼠映射互斥防护与自然滚轮反转）、屏幕 0°/90°/180°/270° 旋转与精确坐标逆映射、`.yrmrec` 二进制录像回放播放器。
  - 全功能工具集：WebCodecs H.264 硬解 + Web Audio Opus + 实时遥测 HUD 折线图 + QoS 延迟根因徽标 + 编解码策略卡片 + 超级屏开关 + 开机密码解锁弹窗 + 设备冲突强制接管弹窗 + 取消定时关机 + 端口映射 + 云键位工作室 + PTY 复用会话切换 + 分级断连横幅 + 一键测速 + 扫码登录 + 设备分组/WoL/多屏/拖拽断点续传/图片剪贴板预览/虚拟手柄/FPS 指针锁定。
- **生产级一键部署包**：
  - [`Dockerfile`](Dockerfile)（非 root Alpine 多阶段/健康检查）、[`docker-compose.yml`](docker-compose.yml)（含 `--profile observability` 联动 Prometheus）、[`deploy/prometheus.yml`](deploy/prometheus.yml)、以及加固型 [`deploy/yoyoremote-server.service`](deploy/yoyoremote-server.service) 与 [`deploy/yoyoremote-agent.service`](deploy/yoyoremote-agent.service)。

---

## 竞品全面对比矩阵

| 能力维度 | **YoYoRemote (v6)** | 网易 UU 远程 4.50 | RustDesk | Sunshine + Moonlight | noVNC |
| --- | --- | --- | --- | --- | --- |
| **完全开源可自托管** | ✅ MIT 全栈零原生依赖 + Docker/Systemd | ❌ 闭源云绑定 | ✅（Pro 闭源） | ✅ | ✅ |
| **零知识 E2EE 默认开启** | ✅ ECDH P-256 + AES-256-GCM | ❌ 仅传输加密 | ✅ NaCl | ⚠️ 配对加密 | ❌ 依赖 TLS |
| **浏览器零安装 + PWA 桌面端** | ✅ 纯原生零构建 + 独立 PWA | ❌ 79MB Qt+WebView2 | ⚠️ Web 版受限 | ❌ 需原生客户端 | ✅ |
| **开放二进制协议 + Dissector** | ✅ YRP v1–v6 规范 + CLI 解析器 | ❌ 私有闭源 | ⚠️ Protobuf | ❌ 私有派生 | ✅ RFB |
| **1080p 静态/局部带宽压缩** | ✅ **−99.7% / −99.3% (2.75ms)** | ✅ 私有编码 | ✅ VP9/AV1 | ✅ 硬编 | ❌ 较高 |
| **实时/延迟批注白板** | ✅ 增量/整笔双模式 + 多人同步 | ✅ | ⚠️ 基础画笔 | ❌ | ❌ |
| **超级屏 / 自定义隐私屏保** | ✅ 虚拟屏管理器 + 非黑屏护盾渲染 | ✅ IddDriver | ⚠️ 黑屏 | ❌ | ❌ |
| **接管门控 / 开机解锁 / 取消关机** | ✅ `scrypt` 5 次锁定 + 强制接管弹窗 | ✅ | ⚠️ 密码 | ❌ | ❌ |
| **内置 TCP 端口转发隧道** | ✅ `TUNNEL_DATA`（回环安全默认） | ✅ 云端 CONNECT | ✅（商业版） | ❌ | ❌ |
| **持久化可分离远程终端** | ✅ `PtyMux` + 64 KiB 回卷重放 | ✅ `uuyc-mux` | ❌ | ❌ | ❌ |
| **QoS 根因诊断 + 编解码策略** | ✅ 6 类根因 + 声明式 JSON 策略 | ✅ `delay_reason` | ❌ 仅数值 | ⚠️ 统计 | ❌ |
| **会话录制 + 回放 + SHA-256 审计** | ✅ `.yrmrec` 录制/回放/防篡改校验 | ✅ | ⚠️ 本地录像 | ❌ | ❌ |
| **Prometheus + 限流安全加固** | ✅ 开箱即用 + 1500 帧 Fuzz 验证 | ❌ 私有埋点 | ❌ | ❌ | ❌ |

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

### 生产级 Docker Compose 一键部署

```bash
# 仅启动 YoYoRemote 服务（持久化卷 + /api/health 健康检查）
docker compose up -d

# 含 Prometheus 实时指标采集（抓取 /api/metrics?format=prometheus）
docker compose --profile observability up -d
```

---

## 全量验证与基准测试矩阵（14 大套件）

```bash
npm test                # 全部单元/协议/策略/Fuzz安全/PTY复用/录制/图片剪贴板/中转池/批注/UX全家桶/跨平台OS/部署/PWA/UI/解析器测试（295 项）
npm run e2e             # v1 端到端冒烟测试（14 项）
npm run e2e:v2          # v2 全栈集成测试（24 项：持久化/REST/WoL/TileDiff/多屏/剪贴板/文件/PTY/多人/确认/E2EE/ABR）
npm run e2e:v3          # v3 全栈集成测试（28 项：H.264/Opus/真实TCP隧道/QoS根因/扫码登录/分组/偏好/云键位/测速）
npm run e2e:v4          # v4 全栈集成测试（16 项：跨断连PTY保活重放/编解码策略API/分级断连+锁屏/HTTP 429限流+Prometheus）
npm run e2e:v5          # v5 全栈集成测试（9 项：RelayPool选路/PNG图片剪贴板/上传暂停精确续传/实时.yrmrec录制+Dissector解析）
npm run e2e:v6          # v6 全栈集成测试（17 项：远程开关/冲突接管/scrypt解锁/超级屏/隐私屏保/多人批注/触控模式/取消定时关机/PWA）
npm run ui:test         # v1 Web 控制端 DOM 集成测试（21 项）
npm run ui:test:v2      # v2 Web 控制端全模块测试（12 项，含真实 Web Crypto E2EE）
npm run ui:test:v3      # v3 Web 控制端全模块测试（11 项，含隧道/键位/测速/扫码/QoS/编码切换）
npm run ui:test:v5      # v4/v5 Web 控制端全模块测试（8 项，含策略卡片/录制/PTY复用/图片剪贴板/分级断连横幅）
npm run ui:test:v6      # v6 Web 控制端全模块测试（14 项，含白板批注/超级屏/旋转/软键盘/触控板/解锁弹窗/取消关机/接管弹窗，0 JS 报错）
npm run test:reconnect  # Agent 断线指数退避自动重连测试（4 项）
npm run bench           # 1080p 原始 RGBA vs SIMD Tile Diff 带宽与耗时基准压测
npm run dissect -- --hex <hex>  # YRP 全 8 帧类型二进制抓包解析 CLI
```

---

## 目录结构

```
yoyoremote/
├── apps/controller/          # 零构建 UU 4.50 Web/PWA 控制端 (index.html, style.css, v6-uu.css, manifest.json, sw.js, icon.svg,
│                             #   decoder.js, rtc.js, tools.js, v3-pro.js, v4-pro.js, v6-annotate.js, v6-uu-ux.js, app.js)
├── packages/
│   ├── protocol/             # YRP v1–v6 协议类型 + 32B 二进制帧 + SIMD 脏矩形/分片/E2EE/隧道 + 声明式 codec-policy.json
│   ├── server/               # 持久化 Store / Auth / SessionPolicyEngine / 滑动窗口限流 / 多节点 RelayPool / 多人房间 / WoL / REST + Prometheus / Hub
│   └── agent/                # 采集 / TileDiff / H.264 / Opus / ABR / QoS / TCP隧道 / PtyMux / 录制器 / 隐私渲染器 / 超级屏 / 跨平台OS / 图片剪贴板 / 沙箱文件 / E2EE
├── deploy/                   # Prometheus 采集配置 + 加固型 systemd 生产单元 (server / agent)
├── Dockerfile & docker-compose.yml  # 生产级容器化一键部署
├── scripts/                  # e2e (v1–v6) / ui-test (v1–v6) / reconnect / benchmark / yrp-dissector
├── test/                     # 21 组单元测试（295 项全绿）
└── docs/
    ├── protocol-spec.md      # YRP v1–v6 开放协议完整规范
    ├── architecture-v2.md    # 架构基线与线协议契约
    ├── re-deep-audit-v3.md   # UU 远程 4.50 REA 深度逆向能力矩阵审计
    └── uuremote-analysis.md  # UU 远程二进制证据分析报告
```
