# YoYoRemote v8 — REA 深度审计报告（Deep Audit v8 Master）

> **状态**：Wave 1 REA 证据合成 · Wave 2A Synthesis · 2026-12-10
> **分析对象**：网易 UU 远程（NetEase UU Remote / GameViewer / uuyc）4.50.0
> **对照基线**：YoYoRemote v7（`packages/{agent,server,protocol}` + `apps/controller`）
> **前版**：[re-deep-audit-v3.md](re-deep-audit-v3.md)（v3 对标 UU 45 项受控能力表）
> **证据源**：`.re/evidence/v8/01-cli-tool.md` … `12-security-zero-trust.md`（12 份报告，
> 共 4,244 行；逐项引用其 §1 REA Evidence Ledger，本报告不另行采集证据）
> **方法**：`reverse-engineer-anything`（REA 6.10.1）静态本地分析 —— PE 表
> （imports/exports/resources/hardening/certificates）、APK 签名、安装树文本
> （INF/JS/HTML/JSON）与本地 strings 提取。不执行目标二进制、不连远端、
> 不抓包、不反编译原生逻辑、不做漏洞利用。每条结论三级标注：
> **[OBSERVED]** = REA `evidence_id` 或文件/行偏移直接证据；
> **[INFERRED]** = 多直接证据的组件归纳；**[UNKNOWN]** = 静态证据边界之外
> （需反汇编/动态捕获，Wave 2 不实现、不猜测）。
> **计数**：84 个不重复的完整 REA `evidence_id`（64 位十六进制）+ 1 个仅截断
> 存档的 ID（报告 11 E6，`ev_585a…6043`）；报告 07 因 jadx provider 未配置
> **无 REA ID**，改用 SHA-256 + 文件偏移作证据锚（见 §0 注、§4）。
> 本报告只主张**架构/协议/UI 对标结论**，不主张任何版权或合规立场；
> 所有 v8 设计均为 clean-room 原创实现（§3）。

---

## §0 Master REA Evidence Ledger（主证据台账）

下表合并 12 份报告的全部 REA 运行。`evidence_id` 以 `ev_<前8>…<后4>` 缩写
（完整 64 位 ID 见各报告 §1 台账行）；同一二进制被多个 worker 复测的，
并列全部 ID。置信度列区分三级：PE 表/字符串字面量为 **[OBSERVED]**，
进程拓扑与状态机组装为 **[INFERRED]**，线缆/IOCTL 细节统一记 **[UNKNOWN]**
（逐项见 §4）。字符串证据（`strings` 本地提取）在 REA 6.10.1 无对应命令，
**不借用** REA ID，一律以「二进制 + 字面量」引用（报告 03/10/11 已明示）。

| # | 二进制/工件 | 子系统（报告） | REA 操作 | `evidence_id`（缩写） | 关键 [OBSERVED] 事实 |
| --- | --- | --- | --- | --- | --- |
| 0.1 | `GameViewer.exe` 79,692,280 B，SHA `c5a6f76b…7a093` | 渲染/UI/协助/文件（04/07/08/11） | exports/imports/resources | `ev_5667ea18…4471d` / `ev_fc4ad13f…c2d29` / `ev_85e84acb…5d93c` | 0 导出；49 DLL、3,552 imports（Qt5Widgets 1,166，raw-input/hotkey/多监视器 USER32 集） |
| 0.1b | 同上 | 安全（12） | hardening/certificates | `ev_c2e333dc…81d1a` / `ev_4dda8d36…ef0e12` | ASLR/HighEntropyVA/NX/CFG-instr 开；ForceIntegrity、guard_cf 关；DigiCert G4 SHA-256 签名 |
| 0.2 | `GameViewerServer.exe` 34,669,560 B，SHA `176bf27f…843e` | 主机守护（05） | imports/resources/hardening | `ev_b81e0bfa…366fc` / `ev_13a5c20e…5811e` / `ev_5ae12c2d…8c288` | 会话负载进程；12 资源；`WTSRegisterSessionNotification`、`onWtsSessionUnlock` [OBSERVED] |
| 0.2b | 同上 | 安全（12） | hardening/certificates | `ev_abcdb234…bbbbb` / `ev_c631577c…306d` | 加固五项同 0.1b；同签名方 |
| 0.3 | `GameViewerService.exe` 8,470,520 B，SHA `0c3dcc3d…05f6aa50a80080` | 主机守护（05）+ 安全（12） | imports/resources/hardening；cert；exposure | `ev_fa874f9c…3984de70` / `ev_a0d867ea…29e9e` / `ev_d619fdca…38fbf397` / `ev_b65f1988…4f97f8` / `ev_ac52c0ed…24f8b54b` | 唯一 SCM 服务（`StartServiceCtrlDispatcherW`）；SYSTEM 监督者；exposure 仅 1 low（PDB 路径），无随附 PDB |
| 0.4 | `GameViewerHealthd.exe`（12 MB 级） | 主机守护（05） | imports/resources/hardening | `ev_82381644…534ee4039` / `ev_2ff01df0…8c549f86` / `ev_0e8ec7b1…facf26f5d` | 进程外看门狗；仅 2 资源（VERSIONINFO+清单）= 无头守护进程 [INFERRED]；回环 HTTP `/healthd/config\|report` |
| 0.5 | `GameViewerLauncher.exe`（11 MB 级） | 主机守护（05）/ 安全（12） | imports/resources/hardening；cert | `ev_951f651e…db0b759dd` / `ev_ddf7ccf6…58ff47d6158` / `ev_c520e977…1575f476b675a` / `ev_24c4f2cf…b8894d` / `ev_60fa780e…1686525` | 快捷方式/自启 shim（`client_launcher.cpp`）；`--auto-run` 动作 [OBSERVED] |
| 0.6 | `crashpad_handler.exe` 2,390,520 B（附带） | 主机守护（05） | imports/resources/hardening | `ev_8a5a3380…7bd0b9` / `ev_4d5ead51…c444e44931ff3ffed6` / `ev_dd0195f4…57a80` | 仅 1 清单资源；各守护进程内嵌 sentry-native 0.5.0 → `\\.\pipe\crashpad_%lu_` [OBSERVED] |
| 0.7 | `streamer.dll` 20,453,368 B，SHA `fa1af76d…1324` | 串流核心（03） | exports/imports/hardening | `ev_0528ad31…98f87f1` / `ev_1b3a0da4…31131d3` / `ev_ed7ce7ec…401ce` | 113 导出 = 2 真 API（`ExchangeControlled/ControllerInterface`）+ 109 Intel `ctl*` + 2 GPU-pref；19 DLL（WS2_32、D3D11/DXGI、AVRT、WINMM） |
| 0.7b | 同上 | 安全（12） | hardening/certificates | `ev_4cb070a1…772069` / `ev_29e344d0…29e3c4611f9ef607cd1` | 加固/签名同 0.1b |
| 0.8 | `StreamerCodecDetector.exe` | 串流核心（03） | exports/imports/hardening | `ev_0d5860a7…5d894c` / `ev_6979c95a…abf38` / `ev_559ece5f…72fab` | 0 导出；12 DLL；GPU 面仅 `D3D11CreateDevice`+`CreateDXGIFactory1`；`--batch <impl> <device_id> <adapter_id>` → `BATCH_DIAG/BATCH_DONE` [OBSERVED 字符串] |
| 0.9 | `nrd_renderer_ipc.dll` 185,336 B，SHA `d3960b8b…aa1a` | 渲染 IPC（04） | exports/imports/resources | `ev_9cb5dfe7…30aa18d2` / `ev_3f41c0f4…35ee90` / `ev_d5f4f7a6…baef885` | 10 导出（demangled）；RPCRT4 DCE-RPC `ncalrpc` + KERNEL32 98 函数 —— 薄 shim 而非渲染器 [INFERRED] |
| 0.10 | `uuyc-cli.exe` 12,666,872 B，SHA `26b62b80…a86` | CLI 工具（01） | imports/resources/exports/hardening/exposure | `ev_95c09023…ff59efe` / `ev_f761fcf3…688cbc` / `ev_feca3042…87841c94e6` / `ev_23439722…569286f` / `ev_e8d6a97d…a5daaeee` | PE32+ x64 控制台 4.50.0.6652；33 DLL/730 imports；0 导出；CLI11+nlohmann/json+protobuf；命名管道 `Global\GAMEVIEWER-IPC-SERVER-…` [OBSERVED] |
| 0.11 | `uuyc-mux.exe` 10,003,448 B，SHA `1551a499…7faaae` | 终端复用（02） | imports/exports/resources/hardening | `ev_16679b0f…731573f` / `ev_09550ca6…4d68f` / `ev_019eeb1a…1fdf867` / `ev_fb98f56e…1b3b` | psmux 3.4.0（MIT）版本资源 [OBSERVED]；全 tmux CLI；Rust portable-pty + 动态 `conpty.dll` `CreatePseudoConsole` |
| 0.12 | `conpty_bridge.exe` 6,556,664 B，SHA `cfbc5dab…78e` | 终端复用（02） | imports/exports/resources/hardening | `ev_a7031a74…3f3f` / `ev_c8e5aabf…200ce128` / `ev_df543f17…933c66` / `ev_70ecf282…94a1bd2fe770b` | UU C++ 每终端 shim：`--shell/--cols/--rows/--stdin-handle/--stdout-handle/--ctl-handle/--uuyc-mux-session/--attempt-token` 等 [OBSERVED] |
| 0.13 | `OpenConsole.exe` 1,066,296 B（上下文） | 终端复用（02） | imports/exports/resources/hardening | `ev_64516e16…3e5d` / `ev_6a9605de…5d9555` / `ev_df0b2990…3989a1` / `ev_7240b67d…0a654cfd` | 微软 Windows Terminal 控制台宿主（`--headless --signal`）；CFG 仅此三者中开启 [OBSERVED] |
| 0.14 | `aria2c.exe`（5.9 MB，PE32/386） | 文件传输（08） | imports/resources | `ev_b94e5b1d…81b1e22df3709bf3` / `ev_68976ea9…1285beb` | **原版 aria2 1.23.0**，仅作 HTTP 插件下载子进程（`Aria2cDownloaderSafe`：addUri/remove/tellStatus），**不是**对等传输引擎 [OBSERVED] |
| 0.15 | `Upgrade.exe` 30,478,840 B，SHA `1199be21…3ec9` | 升级/插件（10） | imports/resources | `ev_228ec3fe…0b8e` / `ev_5f485964…a42cc32f` | Qt5+aria2+MD5/Authenticode（**无增量**）；两步 `upgrade.ini`；失败配额；重拉起失败回滚 [OBSERVED] |
| 0.16 | `cleanup_utils.exe` 11,228,664 B，SHA `994748ea…520a9` | 卸载（10） | imports/resources | `ev_91276d58…8b6e` / `ev_890117a6…1e199` | 清单与 Upgrade 字节级一致；登出/token 拆除、Nevaudio 检查、残留清扫、survey 退出 [OBSERVED] |
| 0.17 | `Nevaudiosdk.dll` 1,707,000 B，SHA `c651eb72…082` | 驱动/音频（06） | exports/imports | `ev_634fd805…0db4677` / `ev_e6c98727…07ee4` | 5 个 ordinal-only 导出（无名）；`DeviceIoControl`、SETUPAPI、bcrypt —— 双向音频桥 [INFERRED]；SDK 内无 Opus/AEC/VAD 字面量 [OBSERVED 阴性] |
| 0.18 | `drivers/DriverHelper.exe` 554,488 B（+`.sig` 136 B） | 驱动生命周期（06） | exports/imports | `ev_9983b16a…708ceb` / `ev_b4a4a312…59bb5` | JSON 生命周期：report/ready/probe/remove；SETUPAPI+newdev+bcrypt；hash 校验分级安装、`DriverHelper.exe.sig` [OBSERVED] |
| 0.19 | `drivers/GameViewerIddDriver.dll` 67,824 B + `.inf` | 虚拟显示（06） | exports/imports | `ev_4f9f24c1…c7a9` / `ev_b279f0ce…c9c4b729` | 单导出 `FxDriverEntryUm`；UMDF2/IddCx IndirectKmd；DXGI/D3D11 共享面呈现；EDID 模式管理 [INFERRED] |
| 0.20 | `drivers/nevaudio/nevaudio.sys` 157,936 B + `.inf`（14K） | 虚拟音频（06） | imports/exports | `ev_d6e53691…47a9c84` / `ev_b0ae009e…7a99e1b43` | KMDF+PortCls miniport；`NE.VirtualAudioCard`；渲染+采集一对端点（host capture=远端麦、host render=系统音频 [INFERRED]） |
| 0.21 | `drivers/uuycinput/uuycinput.sys` 51,440 B + `uuycinputmf.sys` 19,696 B | 虚拟 HID（06） | imports/exports | `ev_4c7f6d1a…079e49a430bd0718e0` / `ev_3edca78a…1016763` / `ev_5fc32d18…759e323` | KMDF+VHF：键盘 6KRO 并集+相对/绝对指针；ECDSA-P521/SHA-512 签名门；关闭释放；鼠标过滤 `VID_5E2A&PID_71B4` [OBSERVED] |
| 0.22 | `drivers/ViGEmBus/ViGEmBus.sys` 249,400 B | 手柄（06） | imports/exports | `ev_19516f0c…6262ec4d6f` / `ev_97a86bdb…61d114cb7b3a97f85` | **原版 Nefarius ViGEmBus 1.21.442**（XOR/DS4 目标+震动回传）[OBSERVED]；PDB 路径 `C:\projects\vigembus\…` |
| 0.23 | `drivers/devcon.exe` 92,672 B（上下文） | 驱动生命周期（06） | imports | `ev_de41898f…34dc7ad25dc67` | 微软原版 devcon [OBSERVED]（生产路径推断为 SetupAPI 直调 [INFERRED]） |
| 0.24 | `nemu-api.dll` 10,529,784 B，SHA `40f44159…d90abb` | RemoteApp（11） | exports/imports/hardening | `ev_3dbfa1ac…82e` / `ev_f679b2d1…8196dd` / `ev_a7528d62…f0f0f0f` | 75 导出（全量宿主管理器：RPCRT4+NamedPipe+WTS token 启动、Main/engine 安装）[OBSERVED] |
| 0.25 | `remote-nemu-api.dll` 4,939,256 B，SHA `a8d2d6b1…9bccccc` | RemoteApp（11） | exports/imports/hardening | `ev_fa20d312…a2a6` / `ev_67166065…31ca` / `ev_585a…6043`（截断存档，无完整 ID） | 45 导出（全量严格子集；自命名仍为 `nemu-api.dll`）；仅 HTTP-to-mainnx 客户端 [OBSERVED] |
| 0.26 | `html/uuycbridge.js` 17,158 B，SHA `6e436b29…fb2b`；`html/skeleton/*`、`webviewhost.tlb` | WebView 桥（10） | `analyze-javascript-application` | `ev_63b9413f…36013`（summary）/ `ev_507e29d9…4cd4b`（parent）；TLB 无 REA ID（系统 strings） | `UUYCBridge v0.0.2`；4 平台传输（WebView2 `hostObjects.host.JSCallCppWithCallbackParameter`/prompt/webkit/`Android.execute`）；`'*'` postMessage+`Math.random` ID（**v8 明令不抄**）[OBSERVED] |
| 0.27 | `uuyc_4.50.0.apk` 28 MB，SHA `cdd3e20f…23a98f` | 移动端（09/07/12） | `inspect-apk-signature` | `ev_fbacd8d6…722d03f7` | v1+v2+v3，单一 RSA 签名者 NetEase (LiZiQi)，无签名轮换/来源戳 [OBSERVED]；package/JNI/类搜索 **BLOCKED**（jadx JAR 未配置）→ DEX/资产本地静态分析 |
| 0.28 | `UURemote_Setup_4.50.0.exe` + 安装目录 `$_38_` | 安全（12） | certificates/exposure | `ev_77b24877…acb1a` / `ev_d82f9154…9d777` | 安装器同签名方；目录级曝光审计仅 1 low（PDB 路径串），无随附 PDB/map/源码映射 [OBSERVED] |
| 0.29 | `streamer-config.json` 763 B（exe+APK 两份） | 编解码策略（03/04） | 直读（无 REA 溯源） | — | 三键：`disable_h265_codec`（GTX6/7/8/9+QUADRO 正则黑名单）、`set_max_decoder_cap`（Lenovo TB371FC 机型封顶）、`force_software_decoder`（驱动年 ≤2024 熔断软解）；`(roles×platforms×硬件谓词)` 三元组 [OBSERVED] |

**横切 [OBSERVED] 事实（多报告交叉确认）**：五大 PE 加固面一致
（ASLR/HighEntropyVA/NX/CFG-instrumented/Authenticode-present 开，
`force_integrity=disabled`、`guard_cf=disabled` 关；报告 01/02/05/12）；
单一 NetEase (Hangzhou) DigiCert G4 SHA-256 签名方贯穿全部 PE 与安装器
（报告 12 E6–E11）；`GameViewer.exe`/`GameViewerServer.exe` 字符串面由
报告 04/07/08/11 四路独立提取互证（Qt11 类名、端点字面量、protobuf
描述符、助手状态机）。**[UNKNOWN] 横切边界**：全部私有线缆格式（IPC
载荷、QUIC 通道角色、protobuf 字段号、IOCTL 码、EDID 字节、TLS 指纹）
—— 见 §4。

> 注（报告 07/09 工具缺口）：REA 的 jadx-headless-mcp 0.7.1 provider
> 未配置（`REA_JADX_MCP_JAR` 未设），`inspect-android-package` /
> `inspect-android-jni-bindings` / `search-android-classes` 均 BLOCKED；
> 报告 07 遂以 GameViewer.exe 偏移 + DEX 字符串池为锚、零 REA ID，
> 报告 09 仅签名一条 REA 证据。报告 10 的 `rea search` 因无
> Ghidra/Hopper/IDA provider 不可用，GameViewer 桥/插件字符串为系统
> `strings`。三者均已在原报告显著声明，本台账如实继承、不补造 ID。

---

## §1 UU Remote 4.50 vs YoYoRemote v7 → v8 Gap & Surpass Matrix

图例：**✅ v7 已有** · **🔶 v7 部分/占位** · **✗ v7 缺失** · **🚀 v8 超越项**
（UU 无对标或刻意超越其弱点）· **🛠 依赖 OS/驱动层**。
「v8 目标」为 Wave 2B 规格（§3），非完成度宣称。

### 1.1 十二子系统总表

| # | 子系统（报告） | UU 4.50 [OBSERVED] 要点 | YoYo v7 差距 | v8 目标 |
| --- | --- | --- | --- | --- |
| 1 | **CLI 工具**（01） | `uuyc-cli.exe`：CLI11 树 `version/status/echo/user/device/cloudpc/assist/input-diag/term/lterm`；遗留 `-d/-r/-b 1–500Mb/-l`；全局 `--json` 信封 `{success,timestamp,data\|error}`；经命名管道连主程序；数值退出码 **[UNKNOWN]** | ✗ **无 `packages/cli`、无 `yoyo-cli`**；引擎（pty-mux/隧道/文件/E2EE）已超 UU 后端但 shell 不可达；`--json` 仅 dissector/benchmark 局部有 | 新 `packages/cli`（`yoyo-cli`）：UU 全树镜像 + 🚀 `term/lterm exec --json` 一次性执行、`device wol`、`file/tunnel/session` 动词、`--code-stdin/--token-stdin` 密钥卫生、公开退出码 0–8、`YOYO_*` env、零守护 server-URL 模式 |
| 2 | **终端多路复用**（02） | `uuyc-mux`=psmux 3.4.0：全 tmux CLI（session/window/pane/layout/copy-mode/buffer/format `#{..}`、目标语法 `session:win.pane`/`%id`/`@id`）；`conpty_bridge` 每终端一 shim；2000 行级历史 [INFERRED] | ✗ 无真 PTY（`resizePty` no-op）、扁平会话、无窗口/窗格/布局/复制模式、单客户端 attach、64KiB 字节环、控制器 `<pre>+<input>` 固定 80×24、无属主校验 | `PtyMuxV2`：node-pty 内核 + 布局树 mux（tmux 子集，加性协议 `pty.window/pane/layout/capture/copy/buffer/preview/format/sync`）；行历史、多客户端只读、warm pool、重启回放；控制器 xterm.js 标签/分屏+前缀键+resize 回路+命令片段库 |
| 3 | **串流核心**（03） | `streamer.dll`：WebRTC+FFmpeg+OpenH264+ngtcp2 单体；(codec×chroma×depth) 协商端到端；H.264+HEVC 硬编一等（NVENC/QSV-oneVPL/AMF/D3D11+OpenH264 软兜底）；GoogCC+pacing；NACK/RTX/RED+FEC 家族（FlexFEC/RSFEC/ULPFEC）+headroom 抑制治理器；PLI/FIR 计数；NetEq 抖动缓冲；QUIC 在 `quic_enabled` 后（角色 **[UNKNOWN]**）；硬件光标=GPU 融帧+`OnCursorChange` 形状通道；HDR scRGB→P010→10bit | 🔶 仅 H.264 编解码（硬编码 `avc1.42E01E`、无 `isConfigSupported`）；`disableH265` 策略已算无消费端；能力探测 grep `ffmpeg -encoders` 且 `hdr_stream:false` 写死；无 RTP/FEC/NACK/PLI（ABR 帧率步进+关键帧节律）；仅有序 DataChannel；无光标帧型；HDR/444 在 v7-types 已声明未接线 | `VIDEO_H265=9`/`VIDEO_AV1=10`/`CURSOR_SHAPE=11`/`MEDIA_FEEDBACK=12` 帧型 + WebCodecs 支持矩阵协商；数据包化 NACK/RTX 环+PLI/FIR+headroom 门控 FEC；码率驱动 ABR；shape-id 光标缓存；4:4:4/10bit 阶梯；独立 `yoyo-codec-detector --batch` 探测探针（§3）；v7 tile-diff 保留为降级末位 |
| 4 | **渲染 IPC 与控制器 UI**（04） | `nrd_renderer_ipc` = DCE-RPC 薄 shim（10 导出）；`GameViewer.exe` Qt5：`mouse_mode∈{0,1,2}` 三模式引擎（智能/模拟/虚拟）、`ConnectionCustomCursor` 流水线+capture-owner、多屏标签/超级屏/虚拟显示、`MiniWindowChrome` PiP、`screen_zoomscale` 三重缩放、`ViewingModeToolbar` 批注协议、function+controller 快捷键工作室、Chroma/HDR、操作指引；无障碍面阴性（UU 缺失）[OBSERVED] | 🔶 仅克隆会话外壳（工具栏/抽屉/HUD/隐私/超级屏开关/智能鼠标勾选框）；**窗口与输入引擎全缺**：光标叠加、PiP、缩放平移、快捷键重映射、多屏标签、鼠标模式状态机皆无（HIGH） | 控制器 v8 工作室：`v8-wall.js`（屏幕标签+网格墙+超级屏合并）、`v8-input.js`（三鼠标模式+硬件光标叠加）、`v8-viewport.js`（缩放/平移+观看工具栏）、`v8-pip.js`、`v8-hotkeys.js`（自定义重映射）、`v8-quality.js`（色调/HDR/延迟原因徽标）；🚀 操作指引+无障碍（UU 阴性面补齐） |
| 5 | **主机守护栈**（05） | 四进程：`Service`（唯一 SCM SYSTEM 监督者，WTS 枚举→winlogon/explorer/elevated/UIAccess token→`CreateProcessAsUserW`、重启退避+崩溃阈值+会话冷却）、`Server`（会话负载）、`Healthd`（进程外看门狗，回环 HTTP `/healthd/*` token+peer-image 鉴权、`capture_dump_and_restart` 有界尝试）、`Launcher`（`--auto-run` shim）；sentry-native+Crashpad 全员；SAS 机制 **[UNKNOWN]**（无 `SendSAS`） | ✗ 无特权监督者（单 Node 非特权进程，仅 systemd `Restart=always`）；无 WTS/会话启动；仅进程内看门狗；无崩溃报告（无 `uncaughtException` 处理）；无 SAS/UAC/解锁/进程管理器；updater 进程内无法替换监督者 | 三进程 `yoyo-hostd + yoyo-agent + yoyo-healthd` + Crashpad 式报告器（脱敏、opt-in）；监督者状态机；HMAC 健康 RPC；远程进程管理器；`SessionBroker`（SAS/UAC/会话切换，OS 金库自动解锁）；Win/Linux/macOS 安装脚本（`deploy/hostd/`） |
| 6 | **驱动/音频/硬件**（06） | Nevaudio KMDF/PortCls 声卡对（`NE.VirtualAudioCard`，一卡双端点）；`Nevaudiosdk` 5 ordinal 导出桥（`DeviceIoControl`）；IddCx UMDF 间接显示；VHF 虚拟 HID+鼠标过滤驱动；原版 ViGEmBus；`DriverHelper` JSON 生命周期；IOCTL/KS 格式/EDID 字节 **[UNKNOWN]**；**无 USB/打印机驱动**（阴性 [OBSERVED]） | 🔶 `audio.ts` 仅出站（`parec`→伪 Opus 载荷误标）；`virtual-display.ts` 仅状态模拟（从不真设模式）；`input.ts` 无触控/手柄/卡键清理；无驱动安装机械；✅ 保留：主机静音恢复、DPMS 熄屏意图、view-only 双门 | 🚀 双向虚拟音频+麦克风混音器（Win KMDF WaveRT / Linux PipeWire）；EDID/HDR 动态显示配置管理器；VHF HID+ViGEm 式手柄（Linux `uinput`）；USB/打印机重定向=**纯绿地协议**（UU 无对标，不冒充对标）；EV+WHQL 签名与分级安装 |
| 7 | **访客快速协助**（07） | 四平面共一会话核：A 持久 `connect_id`+验证码（临时轮换/自定义 8–16 位字母+数字/两者 × `by_password\|by_confirmation\|both`；轮换节律：每次远控后/每小时/12h/24h）；B 一键邀请文本 3 模板；C `/api/v1/guest/create` 零账号访客主体（**仅 Windows 客户端**，Android 零 guest 字面量 [OBSERVED 阴性]）；D v2 分享房间加入；`control_mode`+`cancel_remote_assist`；`connect_id` 长度 **[UNKNOWN]**（「9 位」无字面量证据） | 🔶 有 6 位一次性访客码+`requiresConfirmation` 布尔、WS 确认停泊、账号设备分享（权限位+过期，保留）；✗ 无持久设备码平面、无验证策略矩阵、无链接/二维码协助流、无访客主体端点、无确认倒计时/过期清扫、控制模式双机制（WS handover vs agent `view_only` command）并存、无已保存协助设备 | `GuestAssistEngine`（与 `DeviceShareEngine` 并列不合并）：9 位稳定设备码（YoYo 自选）+临时 PIN 轮换枚举+可选自定义 PIN（8–16 规则照搬 [OBSERVED]）+`verifyPolicy` 二轴；UU 路径 REST（YoYo 载荷）；WS `assist.*`（§3）；`/join` 零账号浏览器加入；控制模式单一通道 + 倒计时过期清扫 |
| 8 | **文件管理与传输**（08） | 对等栈 = protobuf `rpc_file_transfer.proto` 完整描述符（Ask/Confirm{skip,resume_point}/Block/BlockConfirm、ReadDir/FileEntry、Rename/DirCreate/Remove*、`FileExist{has_same,has_transfering}`、`file_op_strategy`、`task_unique_id`）；`file_trans_v1..v4`（v4 首版 3.13.1）+FTP2 RESUMABLE/SPEEDY/LIST_COMPRESS 标志；接收端 temp+metadata 续传；`max_total_speed` 限速；双窗格 UI+持久任务库；aria2c 与对等传输无关 | 🔶 `files.ts` 仅 `listDir`+单文件 offer/accept、内存 pause/resume+offset、整文件 SHA-256（失配删文件）；✗ 无远程 CRUD、无文件夹任务、无并行多流、无逐块校验、无冲突策略（上传静默截断）、无限速、无任务中心；✅ 沙箱+符号链接逃逸守卫保留发扬 | `FileSystemService`：`fs.list/stat/mkdir/rename/delete/exists/dirSize`；计划→预检→执行的文件夹清单传输；256KiB 多流块（bitmap ack）+逐块 CRC+检查点元数据 delta 续传（`source_changed` 守卫）；令牌桶限速；冲突策略 overwrite/skip/rename/resume；双窗格文件管理器；aria2 **不**进对等路径（仅可选 HTTP 加速下载决策 §5.6） |
| 9 | **Android 触控与键映射**（09） | 四模式为**版本门控能力**：`pad_touch`/`virtual_mouse`（1.1.0）、`simulate_mouse`（3.1.37）、`smart_mouse`（3.2.1）；VKPlan schema（`single_key/direction_swipehold/directional_mouse_scroll/macro_sequence`、`rel_x/rel_y`%、radius、`press_and_lock/dragged`、sensitivity）；10 条 `/api/v1/keymapping/*`（含官方方案 list_with_version/share/shared-info）；virtual_key 视图族（Wheel/CollectionWheel/Macro/Mouse/Combined）；15 套参数化虚拟键盘布局；转移图 **[UNKNOWN]** [INFERRED] | ✗ v7 普查：`v3-pro.js`/`v6-uu-ux.js`/协议/agent 中四模式名 0 命中；键映射仅 `{key,x,y,pad}` 扁平行、无宏/摇杆/轮盘/官方方案/分享码；`InputEvent` 无触控种类；仅单 QWERTY 虚拟键盘 | `KeymapStudioV8` 可视化叠加编辑器（组合键/宏序列/虚拟摇杆/轮盘菜单/JSON 分享码/官方方案库）+ 四模式 HUD（`input.mouse_mode` 协议）；协议+agent 扩展触控事件；陀螺/径向菜单标 **v8 原创**（UU 无证据，不冒充对标）；响应式移动/平板 PWA 控制器 |
| 10 | **WebView 桥/插件/升级**（10） | `uuycbridge.js` 四平台 RPC（码 `0/-1/-2/-4`、门面名 `getTicket/getHeaderParams/…`）、`webviewhost.tlb` COM 契约、skeleton/error 页；插件：ticket→`by_ticket` 登录、`X-Param-Plugin-Ident` HMAC、protobuf `StartDownloadAndInstallPlugin`；`Upgrade.exe` 全量升级（MD5）+两步 ini+失败配额+回滚重拉起；`cleanup_utils` 干净卸载 | ✗ 无桥、无插件 SDK、无 skeleton 屏、无卸载伴侣；✅ updater 反超：单文件 SHA-256 原子暂存+回滚+defer-when-busy（UU 为 MD5 无增量）；但仅观测型接线（控制器无用户_update 提示/进度） | 🚀 加固 `YoYoBridge`（origin 白名单+CSPRNG ID+类型化回调，弃 `*`/`Math.random`）；Plugin SDK+Hook API（`packages/plugin-sdk`、server 注册表）；skeleton 加载态；**签名清单增量 updater**（Ed25519 清单+SHA-256 块，弃 MD5）；干净卸载伴侣 |
| 11 | **RemoteApp 与舰队墙**（11） | Plane A QuickLaunch：会话内扫→钉→启动→聚焦（protobuf `QuickLaunchAppItem`/`LaunchApp`+`/api/v1/app/{list,pin,%s/action}`+白名单）；Plane B MuMu 播放器控制（`MumuOperate/MumuControl`、`mumu_control` 门、宿主 `nemu_api_load`）；**阴性**：无多设备墙/广播/舰队作业（仅壁纸+multi_screen 窗口）[OBSERVED] | ✗ 无应用目录/钉选/远程启动（会话仅画面）；无模拟器适配；单画布一会话；`pane-cloudpc` 为「付费服务未提供」桩；✅ 设备分组/偏好/策略/分享/WoL/审计可复用 | `apps.ts` RemoteApp 域模型（目录+图标+钉选+启动+聚焦，同意门控）；舰队墙 🚀：只读缩略图墙→点击提升焦点 + 广播输入 + 批量作业账本（jobs ledger）（UU 无对标，v8 原创超越项）；模拟器/云设备为 P3 适配接口 |
| 12 | **安全与零信任**（12） | PE 加固均匀（§0）；单签名方 DigiCert G4+RFC3161；曝光审计仅 PDB 路径 low；APK v1+v2+v3 单 RSA 无轮换；线缆加密/前向保密/审计防篡改 **[UNKNOWN]**（REA 不可见线缆）；企业版能力为厂商公开材料 [INFERRED] | 🔶 原语不错、生命周期缺失：7 天不可吊销明文 bearer token、无 2FA、静态 E2EE 密钥+未认证 hello（无 rekey）、限速 IP 可经 XFF 伪造（`ratelimit.ts:181`）、2000 事件可变审计数组（自过滤、写即改史）、无 CIDR/geo/设备策略、无发布卫生标准 | 🚀 企业零信任（核心内含）：RFC 6238 TOTP+恢复码+可吊销会话+锁定；HKDF 逐会话 rekey（epoch 递进）+认证 hello；CIDR/geo/设备信任策略引擎（+可信代理修复）；**哈希链签名审计** JSON/CSV 导出+auditor 只读角色；动态会话水印；发布门：`/FORCEINTEGRITY`+PDB 路径剥离+曝光=0（超 UU 条） |

### 1.2 跨子系统判读 [INFERRED]

1. **v7 的存储量与 v8 的真空带**：v7 已在服务端引擎（房间/分享/策略/审计/
   限速）、agent 管道（pty-mux/files/e2ee/updater）与控制器外壳上投入，
   缺口集中在三处「最后一公里」——shell 入口（01）、真 PTY/编解码/驱动
   内核面（02/03/06）、窗口与输入引擎（04/09）。v8 范围即此三带，不推倒
   v7 引擎。
2. **UU 的强项是「面」非「芯」**：其媒体芯（WebRTC 单体）、守护栈、
   驱动栈确为工业级；但 CLI 退出码、协助线缆、IOCTL 等契约面多为
   **[UNKNOWN]** 黑盒，且桥（`*` postMessage）、升级（MD5 全量）、
   协助会员门（观看模式权益化）留有明确可超越点。
3. **凡 UU 阴性/弱证处，v8 皆标原创**：舰队墙/广播（11 阴性）、
   USB/打印机（06 无驱动）、无障碍（04 阴性）、哈希链审计与 rekey
   （12 竞品普查皆无）——§2 矩阵以 🚀 区分「对标超越」与「无对标原创」，
   不混淆。
4. **保留件清单**（v7 已超 UU、v8 不降级）：零知识 E2EE 默认面、
   沙箱+防符号链接逃逸（08）、SHA-256 原子 updater 机械（10，换签名
   清单外壳）、scrypt 解锁凭据模式（07 复用）、offset 寻址文件块写
   （08 并行化地基）、Prometheus/审计端点（12 升级为哈希链）。

---

## §2 Market-Wide Competitive Benchmark Matrix（市场竞品矩阵）【§2】

> YoYoRemote v8（目标规格）vs UU Remote 4.50（REA [OBSERVED]）vs
> RustDesk（OSS & Server Pro）vs Parsec（Teams/Enterprise）vs
> Sunshine+Moonlight vs AnyDesk（Enterprise/On-Prem）vs ToDesk。
> 竞品行（UU 除外）为**公开厂商文档归纳**（clean-room 产品比较，非
> 二进制声明）；UU 线缆加密类行为 **[UNKNOWN]**（报告 12 §1.6/§2）。
> 图例：✅ 已交付 · ⚠️ 部分/付费档/opt-in · ❌ 缺失 · ❓ 未公开 ·
> 🚀 该列标杆或 v8 超越项。

| 能力 | YoYoRemote v8 | UU Remote 4.50 | RustDesk OSS → Pro | Parsec | Sunshine+Moonlight | AnyDesk | ToDesk |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 媒体编解码（H.264/HEVC/AV1 硬编） | 🚀 WebCodecs 矩阵协商+软兜底阶梯 | ✅ NVENC/QSV/AMF/D3D11+OpenH264 | ✅ H.264/HEVC（硬编随平台） | ✅ 低延迟编解码栈 | ✅ NVENC/QSV/AMF/VA-API 全矩阵 | ✅ 自研编解码 | ✅ 硬编为主 |
| HDR / 10-bit / 4:4:4 | 🚀 声明协商+阶梯降级 | ✅ scRGB→P010 10-bit；444 在策略面 | ⚠️ 随编解码实现 | ⚠️ 色彩深度随客户端 | ⚠️ HDR 有、444 非主线 | ⚠️ 画质档位为主 | ⚠️ 画质档位为主 |
| 传输可靠性（FEC/NACK/PLI/RTT 拥塞） | 🚀 v8 RL 层（headroom 门控 FEC 对标） | ✅ GoogCC+NACK/RTX/FEC 家族+PLI/FIR | ⚠️ 自研传输，无公开 FEC 细节 | ✅ 内核级可靠性栈 | ❌ 无（RTP 裸流+关键帧节律） | ⚠️ 闭源传输 | ⚠️ 闭源传输 |
| QUIC 媒体面 | ⚠️ 评估中（角色未定，不宣称） | ⚠️ ngtcp2 已链接、flags 后置，角色 **[UNKNOWN]** | ❌ TCP/UDP 自研 | ❌ 自研 UDP | ❌ RTSP/RTP over TCP/UDP | ❌ 自研 | ❌ 自研 |
| 硬件光标形状通道 | 🚀 `CURSOR_SHAPE` 帧（shape-id 缓存） | ✅ GPU 融帧+形状通道+NvAPI 光标 | ⚠️ 远程光标渲染 | ✅ 低延迟光标模式 | ⚠️ 系统光标捕获 | ⚠️ 远程光标 | ⚠️ 远程光标 |
| 虚拟显示/虚拟音频（内核） | 🚀 Win KMDF/IddCx + Linux PipeWire/uinput | ✅ IddCx+nevaudio 双端点卡 | ⚠️ 虚拟显示驱动（Pro 侧） | ❌ 无虚拟显示倡导 | ❌ dummy-plug 等 OS 技巧 | ⚠️ 显示驱动随版本 | ⚠️ 显示驱动随版本 |
| 远程终端多路复用 | 🚀 tmux 级布局树+绑定重连 | ✅ psmux+conpty_bridge | ❌ 仅单终端（其归档客户端） | ❌ | ❌ | ⚠️ 命令行会话（企业） | ⚠️ 终端功能随版本 |
| 文件传输（续传/并行/冲突） | 🚀 多流块+bitmap ack+delta 续传 | ✅ proto 栈+temp/meta 续传+双窗格 | ⚠️ 基础传文件 | ❌ 非主线 | ❌ | ✅ 企业文件管理 | ✅ 文件传输 |
| 移动触控模式/云键映射 | 🚀 四模式 HUD+可视工作室+分享码 | ✅ 四模式能力+VKPlan 云+官方方案 | ❌ 键映射非主线 | ⚠️ 移动端触控 | ⚠️ Moonlight 触控/手柄 | ⚠️ 移动端基础控制 | ⚠️ 移动端键鼠映射 |
| 访客零账号协助 | 🚀 9 位码+PIN 矩阵+链接/二维码+倒计时 | ⚠️ 设备ID+验证码（强）；访客主体仅 Win、会员门观看模式 | ⚠️ ID+一次性密码模型 | ❌ 需账号 | ❌ 配对 PIN（自托管） | ⚠️ 设备 ID+密码 | ⚠️ 设备码+临时密码 |
| RemoteApp/应用级远控 | 🚀 目录+钉选+启动聚焦 | ✅ QuickLaunch+MuMu 双面 | ❌ 整屏远控 | ❌ 整屏远控 | ❌ 整屏串流 | ❌ 整屏远控 | ❌ 整屏远控 |
| 多设备墙/广播/批量作业 | 🚀 缩略图墙+广播输入+jobs 账本 | ❌ 无（阴性 [OBSERVED]） | ⚠️ 多窗口，无舰队墙 | ⚠️ Teams 设备管理 | ❌ 单主机模型 | ⚠️ 地址簿+批量部署（无广播墙） | ⚠️ 设备列表，无广播舰队 |
| CLI/脚本化/headless | 🚀 `yoyo-cli` 全动词+`--json`+退出码契约 | ✅ `uuyc-cli` 全树（退出码 **[UNKNOWN]**） | ⚠️ `--server` 等参数面 | ❌ | ⚠️ `sunshine` 配置面 | ⚠️ 命令行接口有限 | ⚠️ 命令行接口有限 |
| 插件生态/热更新 | 🚀 Bridge+Plugin SDK+Hook+签名增量更新 | ⚠️ 有插件/API 与全量升级（MD5、无增量） | ⚠️ 插件面有限 | ❌ | ⚠️ Sunshine 插件生态（社区） | ❌ | ❌ |
| 账号 2FA（TOTP） | 🚀 **核心内含** TOTP+恢复码 | ⚠️ 网易账号 OTP（企业强制度 **[UNKNOWN]**） | ⚠️ **Pro 独占**（OSS 无） | ✅ Teams/Ent 含 | ❌ | ✅ Ent 含 | ⚠️ 账号安全随版本 |
| SSO/IdP | ❓ v8 规划（OIDC 界面预留，见 §4） | ❓ 企业面 **[UNKNOWN]** | ✅ LDAP/AD+OIDC（Pro） | ✅ Enterprise SSO | ❌ | ✅ SAML/OIDC | ⚠️ 企业版面 |
| E2EE 前向保密/rekey | 🚀 HKDF 逐会话 rekey+认证 hello | ❓ 算法/密钥交换 **[UNKNOWN]** | ✅ NaCl E2EE（会话密钥）; 无周期 rekey 公开 | ✅ AES/TLS 级 P2P 加密 | ❌ 长期配对证书（妥协即持久信任） | ✅ TLS/E2EE 宣称 | ⚠️ 传输加密宣称 |
| IP 允许列表/geo/设备信任 | 🚀 CIDR+geo+设备三信号一策略 | ❓ 账号设备绑定；CIDR **[UNKNOWN]** | ⚠️ ACL/地址簿（Pro），无 CIDR+geo 引擎公开 | ⚠️ RBAC 机器权限 | ❌ | ✅ ACL+IP 白名单（其长板） | ⚠️ 企业策略面 |
| 防篡改审计（哈希链+签名导出） | 🚀 全场唯一公开宣称级（v8 P2 落地后） | ❓ 日志宣称；防篡改 **[UNKNOWN]** | ⚠️ 连接/文件日志+告警（**Pro**）；无密码学防篡改 | ✅ Teams/Ent 活动日志；无哈希链 | ❌ 本地日志 | ✅ 会话/审计报告；SIEM 导出≠防篡改 | ⚠️ 企业审计面 |
| 会话水印/防泄漏 | 🚀 动态叠加（用户名·设备·会话·IP·时钟，移动） | ⚠️ 企业宣称水印；4.50 二进制未证实 [INFERRED] | ❌ | ❌ | ❌ | ⚠️ 录制/报告为主 | ⚠️ 企业功能面 |
| 自托管/数据驻留 | ✅ 全栈自托管（TS 服务+agent） | ❌ 云绑定（网易 relay）[INFERRED] | ✅ `hbbs/hbbr` 完全自托管 | ⚠️ 云管+自有云主机 | ✅ 完全自托管（单主机） | ✅ On-Prem 设备选项 | ⚠️ 企业私有化面 |
| 开源可审计 | 🚀 TS 全栈+开放协议（YRP 文档化） | ❌ 闭源 | ✅ OSS 核心开源 | ❌ 闭源 SaaS | ✅ 两端开源 | ❌ 闭源 | ❌ 闭源 |
| 合规姿态 | ⚠️ v8 P2 后可支撑 SOC2/ISO 证据链（不宣称认证） | ❓ 未核实 | ⚠️ 部署依赖；Pro 审计助 GDPR/HIPAA 证据 | ✅ SOC 2 Type II（厂商声明） | ❌ 家用实验室模型 | ⚠️ HIPAA/GDPR（Ent/On-Prem 控制面） | ⚠️ 企业合规面 |
| 二进制发布卫生 | 🚀 目标超 UU：ForceIntegrity 开+PDB 剥离+曝光 0 | ✅ 均匀 ASLR/NX/CFG-instr+单 DigiCert 签名；⚠️ PDB 路径泄漏、ForceIntegrity 关 | ⚠️ OSS 构建可复现性随版本 | ❓ SaaS 客户端未 REA 审计 | ⚠️ 开源构建 | ❓ 未审计 | ❓ 未审计 |

**矩阵判读 [INFERRED]（报告 12 §2 五点 + 本轮新增）**：① 哈希链审计与
周期 rekey 无一家作为头条功能交付——v8 P1/P2 落地后为可宣称差异点；
② TOTP 在 RustDesk 被 Pro 墙、Parsec/AnyDesk 在企业档——核心内含
2FA 直接改写价格-合规曲线；③ IP 允许列表是 AnyDesk 企业长板，
v8 须以 CIDR+geo+设备三信号超越单维 ACL；④ UU 的二进制卫生是
发布工程标杆（v8 在 ForceIntegrity/PDB 剥离/轮换 lineage 三点反超）；
⑤ Sunshine+Moonlight 为「便利配对无企业外围」的反面教材——YoYo
不得以无保护配对换取易用性宣称。
**ToDesk 注**：其行据公开产品面归纳（国内企业远控、设备码模型、
文件/终端/键鼠映射齐全、舰队墙与防篡改审计未见头条），未做 REA
二进制审计，与 UU 行同一证据等级之外的公开资料级，特此声明。

---

## §3 v8 Clean-Room Modular Architecture Map（模块-证据映射）【§3】

Wave 2 实施以加性协议演进（`PROTOCOL_VERSION = 1` 与 YRM1 32 字节头
**字节不变**，见板 #26 波次 2A 基础工）为地基：`frame.ts` 新增
`VIDEO_H265=9` / `VIDEO_AV1=10` / `CURSOR_SHAPE=11` / `MEDIA_FEEDBACK=12`
（width=子类型 1=NACK/2=PLI/3=FIR/4=FEC_REPAIR）/ `AUDIO_MIC_OPUS=13`
及编解码辅助；`v8-types.ts` 提供全部控制面消息族与运行时校验器。
下表每行：**模块 → 路径 → REA 证据锚（报告§）→ 协议面**。
设计铁律（各报告 §4 共通）：复刻**契约形状**（动词/状态机/字段名
语汇），永不复刻代码、密钥、VID/PID、专有线缆字节；UU 标
**[UNKNOWN]** 处一律 YoYo 自定语义并在代码注释标明。

| Wave 2B 模块 | 路径 | REA 证据锚 | 协议/契约面 |
| --- | --- | --- | --- |
| 协议帧扩展 | `packages/protocol/src/frame.ts`（加性） | 03 §4.1–4.3（H265/AV1/光标/FEC）；04 光标流水线；06 麦克风 | `VIDEO_H265/VIDEO_AV1/CURSOR_SHAPE/MEDIA_FEEDBACK/AUDIO_MIC_OPUS` + 编解码辅助函数 |
| v8 控制面类型库 | `packages/protocol/src/v8-types.ts`（新）+ `index.ts` 再导出 | 全部 12 报告 §4 协议节；板 #26 清单 | `assist.*`、`fs.*`+`file.transfer.config`、`pty.window/pane/layout/capture`、`input.mouse_mode`+`cursor.shape.meta`、`audio.mic.state`+`audio.mixer.set`、`media.codec.offer/answer`+`media.nack/pli`+`media.fec.config`、`app.catalog/pin/launch/action`+`fleet.broadcast.input`+`fleet.job.*`、`keymap.profile.sync/share.code`、`proc.list/kill`、`e2ee.rekey(.ack)`+`security.watermark.config`；`V8_MESSAGE_TYPES`/`V8_VALIDATORS` |
| CLI 前门 | `packages/cli`（`yoyo-cli`，零依赖 TS bin） | 01 §7 全节（命令树/信封/退出码/IPC 架构）；02 `lterm`；07 `--code-stdin` | UU 树镜像 + 🚀 `exec --json`/`wol`/`file`/`tunnel`/`session`；退出码 0 成功/2 用法/3 未认证/4 离线/5 拒绝/6 超时/7 冲突/8 内部（YoYo 定义，填 UU **[UNKNOWN]**） |
| 服务器·零信任引擎 | `packages/server/src/auth.ts` 演进 + 新 `audit-chain.ts` + 策略模块 | 12 §4.1–4.4、§4.6 | TOTP+恢复码+可吊销会话（哈希存储）；HKDF rekey（`e2ee.rekey{epoch,saltHex,hkdfInfo}`）；CIDR/geo/设备策略 + trusted-proxy 修复；`audit-checkpoint` Ed25519 签名段 + `/api/v1/audit/export?format=json\|csv` + `role: user\|admin\|auditor` |
| 服务器·访客协助引擎 | `packages/server/src/guest-assist.ts`（新，与 `device-share.ts` 并列） | 07 §4.1–4.3（四平面/端点路径/状态名） | UU 路径 REST（YoYo 载荷）：`/api/v1/guest/create`、`/guest/room/create`、`/guest/qrcode/abstract`、`/api/v2/room/join/share/by_code\|by_confirmation`、`/share/control_mode`、`/share/cancel_remote_assist`、`/device/share/info/refresh_id\|saved`；9 位设备码+临时 PIN 轮换枚举+自定义 PIN 正则+确认倒计时清扫；审计全转换 |
| 服务器·RemoteApp 引擎 | `packages/server/src/apps.ts`（新）+ store 扩展 | 11 §5.1–5.3（Plane A 形状；Plane B 仅作 P3 适配位） | 目录/图标/钉选/白名单域模型；REST `/app/catalog` 家族（YoYo 路径）；hub `app.catalog.query/report`、`app.pin/launch/action`（同意门控） |
| 服务器·舰队引擎 | server jobs 账本 + hub 广播面 | 11 §6（UU 阴性 → 原创）；04 多屏概念 | 🚀 `fleet.broadcast.input`（单操作者多设备）、`fleet.job.dispatch/status`（批量作业账本：幂等键+逐设备结果+重试） |
| Agent·文件管理器 | `packages/agent/src/files.ts` 演进 → `FileSystemService` | 08 §5.1–5.6（proto 描述符形状、FTP2 标志语义、temp/meta 续传） | `fs.list/res|stat|mkdir|rename|remove|exists|dirSize` + `file.transfer.config{conflictPolicy,maxBytesPerSec,parallelStreams,bitmapAck}`；256KiB 块+CRC32+SHA-256 终验；沙箱守卫继承 v7 |
| Agent·终端多路复用 V2 | `packages/agent/src/pty.ts` + `pty-mux.ts` 重写（API 兼容） | 02 §4.1–4.6（psmux 命令面/布局/复制模式/桥参数面） | `pty.window.new/close`、`pty.pane.split/close/focus`、`pty.layout.sync`、`pty.capture`；node-pty 真 PTY（Win ConPTY）；布局树+行历史+多客户端只读+warm pool；属主校验（补 v7 缺口） |
| Agent·编解码探测器 | 新 `yoyo-codec-detector`（agent 伴生探针） | 03 §2.5/§4.5（`--batch` 面）；`streamer-config.json` 三键策略形 | `--batch <impl> <device_id> <adapter_id>` → 结构化支持矩阵（codec×chroma×depth×HW/SW）；声明式 `codec-policy` 降级链（roles×platforms×谓词三元组同构）；探测仅建议、永不阻塞启动 |
| Agent·FEC/NACK 引擎 | agent 媒体面 + `abr.ts`/`qos.ts` 演进 | 03 §2.3/§4.2（GoogCC 面、headroom 治理器、PLI/FIR 计数语汇） | `MEDIA_FEEDBACK`：NACK 序列环+RTX 重传窗口、PLI/FIR 关键帧请求、FEC_REPAIR 分组（baseSeq+groupSize+repairIdx）；码率驱动 ABR（替帧率步进近似）；头余量门控防 FEC 自拥塞 |
| Agent·光标引擎 | agent 形状编码 + 控制器叠加缓存 | 03 §2.3/§4.3（OnCursorChange 面）；04 `ConnectionCustomCursor` 面；09 模式语汇 | `CURSOR_SHAPE` 帧：`[u32 shapeId][u16 hotX][u16 hotY][u8 format 0=rgba/1=deflate-rgba/2=hidden/3=system][u8 systemCursorId][bytes]`；shape-id 缓存字典（重复形状只发引用） |
| Agent·麦克风音频 | `packages/agent/src/audio.ts` 演进 + 混音器策略 | 06 §2.2/§4.1（双端点卡形状；Opus/AEC/VAD 为 YoYo 原创选择） | `AUDIO_MIC_OPUS=13`（width=声道、height=采样率、载荷=Opus 包）；`audio.mixer.set{masterGain,micGain,systemMute,micMute,aecEnabled,vadThreshold}`；系统音频与麦克风双路入混 |
| Agent·进程管理器 | agent 新能力面（`process-manager.ts`） | 05 §4.3（Toolhelp 枚举面、`ACTION_TYPE_SHOW_TASKMGR` 语汇） | `proc.list.req/res`、`proc.kill`（特权通道 consent 门 + 审计；普通 agent 进程仅自有会话面） |
| Agent·主机监督者 | 新 `deploy/hostd/` + agent 监督面（`host-supervisor.ts`） | 05 §4.1–4.5（三进程拓扑/退避状态机/CAD 面）；06 §2.7 生命周期面；10 §4.5 卸载面 | `yoyo-hostd`（systemd/SCM/launchd）→`yoyo-agent`+`yoyo-healthd`；`SessionBroker`（SAS/UAC/切换，OS 金库解锁）；Crashpad 式脱敏报告器；安装脚本 `--dry-run` + 卸载状态保留/清除二选 |
| Agent·插件 SDK 与升级 | `packages/plugin-sdk`（新）+ `packages/bridge` + `updater.ts` 演进 | 10 §4.1–4.4（桥门面名与码位、ticket 流、两步升级+回滚机械——形取芯换） | `YoYoBridge.call/onEvent` 类型化 RPC（码 `0/-1/-2/-4` 兼容）；插件 Hook API + server 注册表；签名清单增量更新（Ed25519 清单+块 SHA-256，弃 MD5；target `exposure=0`） |
| Agent·虚拟硬件层 | 驱动伴生（Win）/ 系统面（Linux/macOS feature-flag） | 06 §4.1–4.5（KS/IddCx/VHF/ViGEm 契约面；IOCTL **[UNKNOWN]** 先行静态反汇编队列 §4.6） | KMDF WaveRT 双端点音频卡；IddCx EDID/HDR 配置管理器；VHF HID（键盘并集+绝对/相对指针+关闭释放）；ViGEm 式手柄；Linux：PipeWire 虚拟音频+xrandr/Wayland 虚拟输出+`uinput` |
| 控制器·v8 工作室群 | `apps/controller/v8-{wall,input,viewport,pip,hotkeys,quality}.js` | 04 §4.1–4.8（多屏墙/三鼠标模式/缩放平移/PiP/快捷键工作室/画质面）；09 §4.2 四模式 HUD | `screen.list/add/remove/focus`、`display.super/virtual`、`input.mouse_mode{pad_touch\|virtual_mouse\|simulate_mouse\|smart_mouse,sensitivity,lock}`、`cursor.shape.meta`；无障碍+操作指引（🚀 补 UU 阴性） |
| 控制器·键映射工作室 | `KeymapStudioV8`（overlay 编辑器） | 09 §4.1/§4.3（VKPlan schema、10 端点面、视图族） | `keymap.profile.sync`（single_key/direction_swipehold/directional_mouse_scroll/macro_sequence/radial_wheel）+ `keymap.share.code`（JSON 分享码）；官方方案库订阅面 |
| 控制器·文件/终端/协助面 | 双窗格文件管理器、xterm.js 终端标签、GuestAssist 卡片 + `/join` | 08 §5.6；02 §4.5；07 §4.4 | 双窗格拖放+任务中心；分屏+命令片段库；`### ### ###` 设备码展示、验证策略选择器、轮换节律选择、粘贴全文解析、等待倒计时、零账号深链加入 |
| 控制器·舰队墙与应用启动 | 会话头 RemoteApp 启动器 + 缩略图墙瓷砖 | 11 §5.4/§6.1–6.3 | 目录网格+钉选区+一键启动聚焦；只读瓷砖墙（点击提升）、广播开关、批量作业进度面 |
| 控制器·信任面 | skeleton 屏 + 水印叠加 + 更新提示面 | 10 §4.3；12 §4.5（水印载荷四元组） | 首绘 skeleton（非 spinner）；`security.watermark.config` 动态斜纹（用户名·设备·会话短号·IP·时钟，10s 漂移，strict 策略需 ack）；更新进度/回滚提示（补 v7 仅观测接线） |

**分波次序 [INFERRED]**（报告 05/08/12 一致）：P0 协议地基（frame+
v8-types）与身份面（TOTP/可吊销/限速修复）→ P1 媒体面（编解码协商/
FEC/光标/探测器）与协助引擎 → P2 文件/终端/进程/审计链/舰队 →
P3 驱动硬件层与发布卫生门。安全（12）与守护（05）的前置约束：
特权面（SAS/kill/自动解锁）默认关闭、经显式 consent + 审计开启。

---

## §4 Honest Scope & Unknowns（诚实范围与未知边界）【§4】

### 4.1 方法与范围声明

- **仅静态、仅本地**：REA PE/Android/JS 分析器 + INF/JSON/JS/HTML
  直读 + 本地 strings（ASCII/UTF-16LE）。未执行任何 UU 二进制、
  未加载任何驱动、未连网易服务器、未抓包、未反汇编原生逻辑、
  未做漏洞挖掘（报告 12 明确 defensive-only）。结论上限于
  「表结构、字符串字面量、文件格式」三类直接证据的组合。
- **良好意愿的阴性声明有边界**：报告 06/11 的「无 Opus/AEC/VAD
  字面量」「无多设备墙」为字面量扫描阴性；压缩/构造生成的字节
  （EDID、密钥表）会逃逸字面量扫描——阴性即「本轮扫描面无」，
  不宣称全二进制不存在。
- **竞品矩阵证据等级**：UU 行为 REA [OBSERVED]；其余六厂商为公开
  文档归纳（含 ToDesk）；YoYo v8 列为**目标规格**（§3），交付后须
  按 12 §4.7 门槛（RFC 向量/XFF 伪造测试/10k 事件链验证/曝光=0）
  逐项验收，未落地前 🚀 仅表示设计超越位，非完成宣称。
- **工具缺口如实继承**：jadx provider 未配置（07 零 REA ID、09 仅
  签名证据）；REA `search` 无原生 provider（10 改系统 strings）；
  REA 无 `strings` 命令（03/04/11 字符串无 REA ID）；TLB 被 REA
  拒收（10 改系统 strings）；11 E6 hardening ID 仅截断存档。
  修复路径：装 jadx-headless-mcp 0.7.1 JAR（SHA-256 `6e5eacf5…ff75`）
  并设 `REA_JADX_MCP_JAR` 后重跑 07/09 面；配 Ghidra ≥12.2 后开 10
  的 `rea search` 深挖面。

### 4.2 剩余 [UNKNOWN] 清单（Wave 2 不得猜测编码）

| 域 | 代表性未知 | 影响与 v8 处置 |
| --- | --- | --- |
| CLI/IPC（01） | 命名管道端点构造、`Global\…IPC-SERVER…` 对象类型、mux socket 路径、**数值退出码**、WS2_32 ordinal 用途 | v8 自定退出码与单 WS/REST 客户端架构；UU 数值码不回填 |
| 终端（02） | mux 管道名/鉴权握手/控制语法、`ctl` 通道分帧、`--attempt-token` 语义、`_render-preview` 编码、前缀键 `C-]` vs `Ctrl+B` 冲突、远端路径走 bridge 还是 `PSMUX_REMOTE_ATTACH` | v8 node-pty 内核自研 tmux 子集；字节级平价非目标 |
| 串流（03） | `Exchange*Interface` vtable 签名/版本、**QUIC 通道角色**（媒体 vs 信令/隧道）与 `test_quic_enable*`、光标形状线缆格式（像素/缓存 id/动画）、AV1/VP9 硬编启用位、逐厂商 (codec×chroma×depth) HW 矩阵、`set_max_decoder_cap` 数值源、控制器 HDR 渲染归属 | v8 以 `CURSOR_SHAPE`/`MEDIA_FEEDBACK` 自有线缆代之；QUIC 不宣称媒体面；HW 矩阵靠 v8 探测器实测补齐 |
| 渲染/UI（04） | `mouse_mode∈{0,1,2}` ↔ 智能/模拟/虚拟的整数映射、`simulate_mouse` 运行时归属（streamer/server 疑）、`nrd_callback` 布局、`nrd_screenshot/nrd_system_operate` 参数 semantics、默认热键表与 `keyboard_shortcut_store` 格式/位置、超级屏拼接归属（host/client）、`Sharpness` 是否引隐藏滤镜 UI | v8 四模式名自有定义（09 能力名锚）；热键存储自研 JSON |
| 守护栈（05） | Healthd 监听端口/token 分发/上报 schema、IPC 载荷协议与 `INIT-KEY` 原语、退避/阈值常量、**SAS 注入机制**（驱动 vs 服务 API）、清单执行级别、`.sig` 校验路径、自动解锁凭据存储（UU 侧） | v8：SAS 机制反汇编前不承诺 `sendSAS()`；自动解锁走 OS 金库；余者自定常量 |
| 驱动/IOCTL（06） | 全部 IOCTL 码（Nevaudiosdk `DeviceIoControl` 调用点）、KS 引脚格式/声道掩码、IddDriver EDID 合成与模式表/上限/HDR 位、uuycinput 报告 ID 与绝对范围映射、LifecycleHelper 报告签名细节 | §4.6 反汇编队列前置（静态 Ghidra）；v8 驱动为自研二进制，不复用 UU 码位 |
| 访客协助（07） | `connect_id`/临时码长度与字符集、v2 `control_mode/upload_sign/confirmation` 载荷 schema、`/guest/create` 请求字段、join-URL 参数名、`refetch` token 规则、`by_code` 是否需账号、临时码 TTL 秒数 | v8 语义全部显式 YoYo 定义（§1.7）；长度争议（9 位）标注为 YoYo 选择非 UU 对标 |
| 文件传输（08） | 块字节大小、`FileTransferOverwriteAction`+`file_op_strategy` 枚举值、SPEEDY 机制（流/压缩/窗）、LIST_COMPRESS 编解码、aria2 启动参数/端口/secret、限速粒度、会员上限、并发任务数 | v8 默认值全为 YoYo 选择；proto 字段号不克隆 |
| Android（09） | REA package/JNI/类表全量（jadx 阻塞）、`UploadVKPlanReq/UpdateVKPlanReq` 字段全集（仅构造前缀 [OBSERVED]）、陀螺输入/径向菜单存在性（阴性）、模式转移条件 | 装 JAR 后重跑；陀螺/径向标 v8 原创 |
| WebView/插件/升级（10） | TLB 精确签名与 `CallbackParams` 绑定、三线缆细节（`plugin_port` 协议/token TTL/`backup_sign`/`StartDownloadAndInstallPlugin` 字段）、`cleanup_utils` 残留清除范围（路径/键/服务）、feedback WebP 与路由对应、`hash_present` 与 aria2-vs-curl 选择策略 | v8 桥/插件/升级全自研语义；仅门面名与码位为兼容语汇 |
| RemoteApp（11） | REST 载荷（仅路径 [OBSERVED]）、`QuickLaunchAppItem/LaunchApp` 字段号、谁加载 nemu 的部署面、MuMu 通道细节 | v8 原创 schema；纳入 §3 时以「行为形状」为限 |
| 安全（12） | UU 线缆加密算法/密钥交换/前向保密、企业 SSO 强制面、CIDR 策略存在性、水印在 4.50 二进制的存在性、合规认证宣称 | 不在矩阵中为 UU 填写猜测值；v8 以自身可验证门槛立项 |

### 4.3 合规与原创声明

本报告及 12 份源报告仅记录**行为契约**（端点路径、动词名、字段名
语汇、状态名、能力形状），不复制专有代码、资产、私有字节或密钥
材料（报告 11 §1 明示）。v8 全部实现按各报告 §4 以 YoYoRemote
原创代码、原创标识符与原创线缆语义落地；引用 UU 字面量仅限短
UI 短语与 Interop 路径名。分析限于本地已归档样本的静态结构与
字符串证据，不主张版权、商标或逆向合规结论。

---

*合成：Wave 2A Synthesis `v8-rea-synthesis` · 输入：`.re/evidence/v8/01–12`（12 份）
· 证据：84 个不重复完整 REA `evidence_id` + 1 截断 ID + 偏移/字面量锚 · 仅编辑 docs/re-deep-audit-v8.md*
