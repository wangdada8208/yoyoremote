<img src="assets/icon.svg" width="64" height="64" alt="">

# YoYoRemote v2

> 免费开源、零知识端到端加密的高性能远程桌面 —— 基于对网易 **UU 远程 4.50** 技术方案的逆向分析，并在协议透明度、默认 E2EE、脏矩形压缩与浏览器零安装体验上实现全面超越。

## 核心特性（v2 旗舰版）

- **协议层（`packages/protocol` — YRP v2）**：
  - 保持 100% v1 向后兼容的 32 字节大端 `YRM1` 固定头，支持 7 种帧类型：`VIDEO_RGBA`、`VIDEO_TILE_DIFF`（64×64 脏矩形 + 逐块 raw/deflate-raw 择优）、`VIDEO_JPEG`、`VIDEO_H264`、`AUDIO_OPUS`、`FILE_CHUNK`（64 位大文件偏移 + SHA-256）、`E2EE_WRAPPED`。
  - 原生 C++ SIMD 分带跳过（`Buffer.compare`）的脏矩形差量编解码器，**1080p 静态画面带宽降低 99.4%、局部更新降低 99.0%，中位编解码仅 ~2.7ms/帧**。
- **默认零知识端到端加密（E2EE）**：
  - 浏览器 Web Crypto API 与 Node Agent 之间直接完成 **ECDH P-256 (SPKI) + SHA-256 KDF + AES-256-GCM** 密钥协商，内层完整媒体帧加密封装在 `E2EE_WRAPPED` 中，中转服务器仅见明文路由头，完全零知识。
- **服务器（`packages/server`）**：
  - 原子持久化存储（`YOYO_DATA_DIR`，支持账号、设备备注/标签/MAC、访客邀请码、会话审计日志跨重启持久化）。
  - UU 对齐 REST API（`/api/v1/device/list`、`/api/v1/device/:id/detail`、`/api/v1/device/:id/wol` 真实 UDP Wake-on-LAN 魔术包、`/api/v1/guest/create`、`/api/v1/audit/logs`、`/api/metrics` JSON & Prometheus 指标）。
  - 多人同房（1 主控 + N 旁观 + 在线控制权移交）、6 位协助码 + 被控端确认流、智能背压丢帧中转（永不丢弃关键帧、`FILE_CHUNK`、`AUDIO_OPUS`、`E2EE_WRAPPED`）。
- **被控端（`packages/agent`）**：
  - 64×64 脏矩形差量编码 + `auto`（ABR 自适应码率/帧率闭环）+ 真实 Linux X11/ffmpeg 自动探测与可交互合成桌面回退。
  - 多显示器枚举切换（`xrandr` / 虚拟双屏）、双向剪贴板（Wayland/xclip/xsel + 内存回退 + 防回声）、沙箱分片文件传输（路径穿越防护 + SHA-256 校验）、远程 PTY 终端桥接、严格 `view_only` 门控与指数退避断线重连。
- **零构建 Web 控制端（`apps/controller`）**：
  - 纯原生 JS/CSS，无打包器；暗黑 UU 专业布局，内置多编码/E2EE 解码器、WebRTC P2P DataChannel + 无缝中转兜底、可折叠实时遥测 HUD（FPS/RTT/带宽/解码耗时折线图）、多屏切换、双向剪贴板、拖拽文件管理器、内置远程终端抽屉、快捷键宏、FPS 指针锁定、虚拟手柄 HUD、访客协助与确认弹窗。

## 目录结构

```
yoyoremote/
├── apps/controller/          # 零构建旗舰 Web 控制端 (index.html, style.css, decoder.js, rtc.js, tools.js, app.js)
├── packages/
│   ├── protocol/             # YRP v2 协议类型 + 32B 二进制帧 + SIMD 脏矩形/分片/E2EE 编解码
│   ├── server/               # 持久化存储 / 鉴权 / 多人房间 / WoL / REST v1 + Prometheus / WS 中转 Hub
│   └── agent/                # 屏幕采集 / Tile Diff / ABR / 多屏 / 剪贴板 / 沙箱文件 / PTY / E2EE / 输入注入
├── scripts/
│   ├── e2e.ts                # v1 端到端冒烟测试
│   ├── v2-e2e.ts             # v2 全栈集成测试（持久化/REST/WoL/TileDiff/多屏/剪贴板/文件/PTY/多人/确认/E2EE/ABR）
│   ├── ui-dom-test.mjs       # v1 控制端 DOM 集成测试
│   ├── ui-v2-test.mjs        # v2 控制端全模块 DOM 集成测试（含真实 Web Crypto E2EE）
│   ├── reconnect-test.mjs    # 断线重连测试
│   └── benchmark.ts          # 1080p 原始 RGBA vs 脏矩形 Tile Diff + Deflate 带宽与耗时基准压测
├── test/
│   ├── protocol.test.ts      # v1 协议单元测试
│   └── v2-protocol.test.ts   # v2 线协议契约一致性测试
└── docs/
    ├── uuremote-analysis.md  # UU 远程 4.50 二进制逆向分析
    ├── architecture-v2.md    # YoYoRemote v2 总架构与竞品对比矩阵
    └── protocol-spec.md      # YRP 协议规范
```

## 快速开始

要求 **Node.js ≥ 22.6**（原生 TypeScript type-stripping，零构建步骤）。

```bash
npm install

# 1. 启动服务器（可选 YOYO_DATA_DIR=./.data 开启磁盘持久化）
YOYO_DATA_DIR=./.data npm run server

# 2. 浏览器打开 http://localhost:8787/ 注册并登录账号

# 3. 启动被控端 Agent（默认启用 64x64 脏矩形压缩，自动探测 X11/ffmpeg）
npm run agent -- --server ws://localhost:8787 --user alice --pass secret --name my-desktop
```

## 测试与基准压测

```bash
npm test                # 协议单元测试（v1 + v2 共 17 项）
npm run e2e             # v1 端到端冒烟测试
npm run e2e:v2          # v2 全栈集成测试（全部 12 大能力）
npm run ui:test         # v1 Web 控制端 DOM 集成测试
npm run ui:test:v2      # v2 Web 控制端全模块测试（含 E2EE/抽屉/HUD/终端）
npm run test:reconnect  # Agent 断线自动重连测试
npm run bench           # 1080p 带宽压缩率 & 编解码延迟基准测试
```

详细逆向分析见 [`docs/uuremote-analysis.md`](docs/uuremote-analysis.md)，v2 架构与竞品对比见 [`docs/architecture-v2.md`](docs/architecture-v2.md)。
