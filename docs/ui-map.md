# UU 远程 UI 模块地图（来自 APK 逆向证据）

> 证据来源：`uuyc_4.50.0.apk` 解包后的 `assets/composeRes/`（Jetpack Compose 资源目录，
> 375 个文件，按功能模块组织）。资源文件名本身即模块/功能清单；本仓库只借用其
> **结构信息**做功能对齐，所有图标与样式均为原创实现，不复用任何官方素材。

## 1. 模块划分（composeRes 顶层目录）

| 模块 | 资源数 | 含义 |
| --- | --- | --- |
| `app/` | 292 | 主界面（设备列表、远程控制会话、工具栏、手势引导） |
| `api-device/` | 25 | 设备类型图标：windows / macos / linux / android / iphone / tv，各含 online/offline 两态 + 各平台壁纸 |
| `kmp-keyboard/` | 20 | KMP 虚拟键盘 |
| `kmp-widget/` | 16 | 共享控件 |
| `plugin-account/` | 7 | 账号（头像、VIP Plate） |
| `plugin-notification/` | 5 | 消息中心 |
| `plugin-cloud/` | 4 | 云电脑（排队、开机） |
| `plugin-scan/` `plugin-file/` `plugin-member/` `plugin-upgrade/` | 1–3 | 扫码 / 文件 / 会员 / 升级 |

## 2. 主界面功能点（由 `app/drawable` 资源名归纳）

### 2.1 首页导航（底部 Tab，4 项）
- 全部设备 `ic_home_all_devices`
- 远程协助 `ic_home_assist`（+ selected 态）
- 云电脑 `ic_home_cloud_pc`（付费功能，免费克隆中置灰）
- 我的 `ic_home_mine`（+ vip 态 `ic_home_mine_vip_*`）

### 2.2 我的（Profile）
头像/VIP  plate、余额、云网盘、消费记录、优惠券、客服、扫码、设置、
反馈、文件、消息、调试、U 币（`ic_home_profile_*`）。

### 2.3 设备卡片状态
开机中 `ic_bg_boot_device` / `ic_loading_boot_device`；空态引导
`empty_device_guide_computer|phone|line`、`assist_saved_device_empty`。

### 2.4 远程控制会话 — 工具栏（24px 图标）
控制中心、显示/分辨率、桌面、键盘、鼠标、声音开/关、麦克风开/关、
标注、任务管理器、隐私屏、锁屏/锁桌面、关机、重启、定时关机、
仅观看、悬浮窗（进入/使能/隐藏）、全屏/退出全屏、隐藏工具栏、
更多、高级选项、自动锁定/解锁、虚拟按键(VK)、手势引导、旋转、
手柄、Mac/Windows 模式、切换通道、U 币、移动数据、网络、
安全/安全警告、附件、开机、时长、单选 radio。

### 2.5 触控板模式
轨迹球 `ic_touchpad_ball`、左/中/右键、关闭、引导 step1–3。

### 2.6 远程光标形状
arrow / cross / hand / help / ibeam / no / person / pin /
resize(all,nesw,ns,nwse,we) / up_arrow / wait；
指针按键 left/right/middle/roller（含 selected 态）。

### 2.7 网络与卡顿指示
network good/normal/bad（18/21 两尺寸）、lagging_hint_network /
lagging_hint_performance、mobile_data_hint、widget_privacy_security_hint。

### 2.8 工具入口（会话内）
文件传输 `ic_tool_file_transfer`、端口映射 `ic_tool_port_mapping`、
终端 `ic_tool_terminal`（输入/密码/锁/kill 会话/快捷键）、
唤醒 `ic_tool_wake_on_lan`、观看模式 `ic_tool_view_mode`、重启/关机。

### 2.9 文件传输
从设备获取、批量管理、清空记录、暂停/继续/重试/取消传输、
文件类型图标（word/excel/ppt/pdf/pic/video/text/shortcut/other）。

### 2.10 会员/运营（免费克隆不实现，仅记录）
vip_badge、member_crown、limited_free_badge、privilege_guide、
campaign_dialog、u_coin。

## 3. 对本仓库（YoYoRemote Web 控制端）的对齐结论

首页 = 侧边导航（全部设备 / 远程协助 / 云电脑[置灰] / 我的）；
设备卡片 = 系统图标 + 在线状态 + 配对码 + 最近活跃 + 「远程控制」；
会话工具栏 = 顶部（设备名/网络质量/时长/结束远程）+ 底部浮动
（控制中心·键盘·鼠标·声音·麦克风 为可交互项；标注/任务管理器/
隐私屏/锁屏/电源/更多 为占位，等后端协议接入）。
