<img src="assets/icon.svg" width="64" height="64" alt="">

# YoYoRemote（v5 旗舰版）

> **免费开源、默认零知识端到端加密、零构建浏览器直连的高性能远程桌面平台** —— 基于对网易 **UU 远程 4.50** 技术架构的深度逆向分析（Clean-Room REA），在协议开放度、默认零知识 E2EE、SIMD 脏矩形压缩、内置 TCP 端口转发、持久化可分离终端复用与 Prometheus 可观测性上全面超越主流开源远程桌面。

---

## 实测性能基准（1920×1080，60 帧实测 `npm run bench`）

| 1080p 场景 | 原始 RGBA | YRP 脏矩形 + Deflate | 带宽节省率 | 中位编码 | 中位解码 | 端到端编解码 |
| --- | --- | --- | --- | --- | --- | --- |
| **静态桌面（Static）** | 580.61 MB | **1.77 MB** | **−99.7%** | **0.98 ms** | **0.00 ms** | **0.98 ms** |
| **局部更新（Partial）** | 580.61 MB | **3.85 MB** | **−99.3%** | **2.46 ms** | **0.29 ms** | **2.75 ms** |
| **全屏运动（Full Motion）** | 580.61 MB | **124.97 MB** | **−78.5%** | 118.83 ms | 17.52 ms | 136.35 ms |

---

## 核心能力全景

- **开放二进制协议（`packages/protocol` — YRP v1–v5）**：
  - 100% 向后兼容的 32 字节大端 `YRM1` 帧头，覆盖全部 8 种媒体/数据帧：`VIDEO_RGBA`、`VIDEO_TILE_DIFF`（64×64 SIMD 分带跳过脏矩形）、`VIDEO_JPEG`、`VIDEO_H264`（Annex-B）、`AUDIO_OPUS`、`FILE_CHUNK`（64 位大文件偏移 + SHA-256）、`E2EE_WRAPPED`、`TUNNEL_DATA`。
  - **声明式三元组编解码降级引擎**（[`codec-policy.json`](packages/protocol/src/codec-policy.json) + [`codec-policy.ts`](packages/protocol/src/codec-policy.ts)，对标 UU `streamer-config.json` GPU 正则黑名单 / 机型封顶 / 驱动年份熔断）与 **8 级规范化断连原因分类**。
  - **Wireshark 级开放抓包解析器**（[`scripts/yrp-dissector.ts`](scripts/yrp-dissector.ts)），一键解析全部 8 种帧类型及 H.264 NAL 单元。
- **默认零知识端到端加密（E2EE）**：
  - 浏览器 Web Crypto API 与 Node Agent 之间自动完成 **ECDH P-256 (SPKI) + SHA-256 KDF + AES-256-GCM** 握手，中转服务器零知识不可见明文，且通过 1-bit 密文/标签/IV 篡改拒绝测试。
- **企业级自托管服务器（`packages/server`）**：
  - 原子 JSON 磁盘持久化（`YOYO_DATA_DIR`）：账号、设备备注/标签/MAC、设备分组、设备偏好、云端键位、访客码、审计日志跨重启保留。
  - **多节点中转池选择器**（[`relay-selector.ts`](packages/server/src/relay-selector.ts)）：EWMA RTT 评分 + 负载感知 + 手动切节点 + 熔断自动恢复。
  - **滑动窗口限流防护**（[`ratelimit.ts`](packages/server/src/ratelimit.ts)）：防登录/注册/扫码爆破（HTTP `429` + `Retry-After` + 防 IP 伪造内存上限）。
  - 完整 UU 对齐 REST API（设备分组/偏好/WoL 真实 102B UDP 魔术包/云键位/测速/三段式扫码登录/编解码策略求值/审计日志）+ **断连自动锁屏（`disconnectLock`）** + **Prometheus 指标导出**（`/api/metrics?format=prometheus`）。
- **旗舰被控端引擎（`packages/agent`）**：
  - 实时多编码切换（`tile` / `h264` ffmpeg libx264·NVENC·VAAPI / `rgba`）+ 自定义 FPS(1–144) 与码率 + `auto`（ABR 自适应闭环）+ 35+ 项受控能力自检上报。
  - **内置 TCP 端口转发隧道引擎**（[`tunnel.ts`](packages/agent/src/tunnel.ts)）：基于 `node:net` 复用同一连接转发任意回环服务（默认拦截非回环地址，`--allow-lan-tunnel` 可按需放开）。
  - **持久化可分离 PTY 终端复用器**（[`pty-mux.ts`](packages/agent/src/pty-mux.ts)，对标 `uuyc-mux/psmux`）：断连自动 `detach` 保活 + **64 KiB 环形回卷缓冲**，跨房间重连秒级回放历史输出。
  - **二进制会话审计录制器**（[`recorder.ts`](packages/agent/src/recorder.ts)）：`.yrmrec` 帧级录制 + 整文件 SHA-256 防篡改校验。
  - **沙箱文件传输**（[`files.ts`](packages/agent/src/files.ts)）：支持暂停/精确偏移断点续传（`pause`/`resume`）+ 路径穿越与 **符号链接逃逸（`realpathSync`）** 双重防护 + SHA-256 校验。
  - **多模态双向剪贴板**（[`clipboard.ts`](packages/agent/src/clipboard.ts)）：文本 + PNG/JPEG/WebP 二进制图片同步（10 MiB 限额 + SHA-256 防回声）。
  - **QoS 根因诊断引擎**（[`qos.ts`](packages/agent/src/qos.ts)）与 **Opus 音频流引擎**（[`audio.ts`](packages/agent/src/audio.ts)）。
- **零构建旗舰 Web 控制端（`apps/controller`）**：
  - 纯原生浏览器脚本，无需构建工具、打开即用：WebCodecs H.264 硬解 + Web Audio Opus + 实时遥测 HUD 折线图 + QoS 延迟根因徽标 + 编解码实时切换 + 端口映射抽屉 + 云键位工作室 + PTY 复用会话切换 + 分级断连横幅 + 编解码策略卡片 + 一键测速 + 扫码登录 + 设备分组/WoL/多屏/拖拽文件/虚拟手柄/FPS 指针锁定。

---

## 竞品全面对比矩阵

| 能力维度 | **YoYoRemote (v5)** | 网易 UU 远程 4.50 | RustDesk | Sunshine + Moonlight | noVNC | MeshCentral |
| --- | --- | --- | --- | --- | --- | --- |
| **完全开源可自托管** | ✅ MIT 全栈零原生依赖 | ❌ 闭源云绑定 | ✅（Pro 闭源） | ✅ | ✅ | ✅ |
| **零知识 E2EE 默认开启** | ✅ ECDH P-256 + AES-256-GCM | ❌ 仅传输加密 | ✅ NaCl | ⚠️ 配对加密 | ❌ 依赖 TLS | ⚠️ TLS |
| **浏览器零安装直连** | ✅ 纯原生零构建全功能 | ❌ 79MB Qt+WebView2 | ⚠️ Web 版受限 | ❌ 需原生客户端 | ✅ | ✅ |
| **开放二进制协议 + Dissector** | ✅ 完整规范 + CLI 解析器 | ❌ 私有闭源 | ⚠️ Protobuf | ❌ 私有派生 | ✅ RFB | ⚠️ 混合 |
| **1080p 静态/局部带宽压缩** | ✅ **−99.7% / −99.3% (2.75ms)** | ✅ 私有编码 | ✅ VP9/AV1 | ✅ 硬编 | ❌ 较高 | ⚠️ JPEG |
| **内置 TCP 端口转发隧道** | ✅ `TUNNEL_DATA`（回环安全默认） | ✅ 云端 CONNECT | ✅（商业版） | ❌ | ❌ | ✅ MeshRouter |
| **持久化可分离远程终端** | ✅ `PtyMux` + 64 KiB 回卷重放 | ✅ `uuyc-mux` | ❌ | ❌ | ❌ | ⚠️ 单会话 |
| **QoS 延迟根因归因 + 编解码策略** | ✅ 6 类根因 + 声明式 JSON 策略 | ✅ `delay_reason` | ❌ 仅数值 | ⚠️ 统计 | ❌ | ❌ |
| **会话录制 + SHA-256 审计** | ✅ `.yrmrec` + 整文件校验 | ✅ | ⚠️ 本地录像 | ❌ | ❌ | ✅ |
| **Prometheus + 限流安全加固** | ✅ 开箱即用 + 1500 帧 Fuzz 验证 | ❌ 私有埋点 | ❌ | ❌ | ❌ | ⚠️ 自有日志 |
| **Windows 虚拟屏/内核手柄驱动** | 🛠 路线图（Linux X11/虚拟双屏已完备） | ✅ IddDriver/ViGEm | ✅ 驱动 | ✅ ViGEm | ❌ | ❌ |

---

## 快速开始

要求 **Node.js ≥ 22.6**（原生 TypeScript type-stripping，零构建步骤、仅 1 个运行时依赖 `ws`）。

```bash
npm install

# 1. 启动服务器（推荐设置持久化目录与区域标识）
YOYO_DATA_DIR=./.data YOYO_REGION=local npm run server

# 2. 浏览器访问 http://localhost:8787/ 注册并登录（或切换扫码登录）

# 3. 启动被控端 Agent（默认 SIMD 脏矩形，可切换 --codec h264，支持 --file-root / --allow-lan-tunnel）
npm run agent -- --server ws://localhost:8787 --user alice --pass secret --name my-desktop
```

---

## 全量验证与基准测试矩阵（10 大套件）

```bash
npm test                # 全部单元/协议/策略/安全 Fuzz/PTY复用/录制/图片剪贴板/中转池/UI组件/解析器测试（174 项）
npm run e2e             # v1 端到端冒烟测试（14 项）
npm run e2e:v2          # v2 全栈集成测试（24 项：持久化/REST/WoL/TileDiff/多屏/剪贴板/文件/PTY/多人/确认/E2EE/ABR）
npm run e2e:v3          # v3 全栈集成测试（28 项：H.264/Opus/真实TCP隧道/QoS根因/扫码登录/分组/偏好/云键位/测速）
npm run e2e:v4          # v4 全栈集成测试（16 项：跨断连PTY保活重放/编解码策略API/分级断连+锁屏/HTTP 429限流+Prometheus）
npm run ui:test         # v1 Web 控制端 DOM 集成测试（21 项）
npm run ui:test:v2      # v2 Web 控制端全模块测试（12 项，含真实 Web Crypto E2EE）
npm run ui:test:v3      # v3 Web 控制端全模块测试（11 项，含隧道/键位/测速/扫码/QoS/编码切换）
npm run test:reconnect  # Agent 断线指数退避自动重连测试（4 项）
npm run bench           # 1080p 原始 RGBA vs SIMD Tile Diff 带宽与耗时基准压测
npm run dissect -- --hex <hex>  # YRP 全 8 帧类型二进制抓包解析 CLI
```

---

## 目录结构

```
yoyoremote/
├── apps/controller/          # 零构建旗舰 Web 控制端 (index.html, style.css, decoder.js, rtc.js, tools.js, v3-pro.js, v4-pro.js, app.js)
├── packages/
│   ├── protocol/             # YRP 协议类型 + 32B 二进制帧 + SIMD 脏矩形/分片/E2EE/隧道 + 声明式 codec-policy.json
│   ├── server/               # 持久化 Store / Auth / 滑动窗口限流 / 多节点 RelayPool / 多人房间 / WoL / REST + Prometheus / Hub
│   └── agent/                # 采集 / TileDiff / H.264 / Opus / ABR / QoS / TCP隧道 / PtyMux / 录制器 / 图片剪贴板 / 沙箱文件 / E2EE
├── scripts/                  # e2e / v2-e2e / v3-e2e / v4-e2e / ui-dom-test / ui-v2-test / ui-v3-test / reconnect / benchmark / yrp-dissector
├── test/                     # 11 组单元测试（174 项，覆盖协议/Fuzz/安全/PTY复用/策略/录制/文件暂停/图片剪贴板/中转池/UI/解析器）
└── docs/
    ├── protocol-spec.md      # YRP v1–v5 开放协议完整规范
    ├── architecture-v2.md    # 架构基线与线协议契约
    ├── re-deep-audit-v3.md   # UU 远程 4.50 REA 深度逆向能力矩阵审计
    └── uuremote-analysis.md  # UU 远程二进制证据分析报告
```
