/**
 * YoYoRemote Wave 7 — 45 项受控能力映射与平台协商引擎
 * (Controlled Ability Map & Platform Negotiation Engine)
 *
 * 1:1 对标网易 UU 远程 4.50 `default_controlled_ability_map.json`（platform=1，
 * 45 项，见 `docs/re-deep-audit-v3.md` §1 对标矩阵）。
 *
 *   - `UU_CANONICAL_ABILITIES`：45 项规范能力（key / 分类 / UU 首版版本 / 依赖信号）
 *   - `buildControlledAbilityMap(signals)`：按宿主运行时信号计算 supported
 *   - `toBooleanAbilityRecord(map)`：向后兼容 `capabilities.report.abilities`
 *   - `negotiateSessionAbilities(hostMap, requested)`：控制端请求子集 → 协商结果
 *
 * 零外部依赖（纯 TypeScript，无 import）。
 */

/** 能力分类：与 UU 受控端能力表的 5 个功能域对齐。 */
export type AbilityCategory = "video" | "input" | "session" | "peripheral" | "ops";

/** 单条能力的协商描述符（下发给控制端渲染开关）。 */
export interface AbilityDescriptor {
  /** 能力键，与 UU 能力表的 feature key 一致。 */
  key: string;
  /** 所属分类。 */
  category: AbilityCategory;
  /** UU 首版引入版本（semver 字符串）。 */
  minVersion: string;
  /** UU 后续升级替换版本（仅在有证据的能力上给出）。 */
  finalVersion?: string;
  /** 当前宿主是否支持。 */
  supported: boolean;
  /** 不支持时的中文原因说明。 */
  reason?: string;
  /** 是否具备增强实现（如硬件编码加速、E2EE 中转等）。 */
  enhanced?: boolean;
}

/** 宿主运行时信号：由 agent 探测后交给协商引擎。 */
export interface HostRuntimeSignals {
  /** 宿主平台。 */
  platform: "linux" | "windows" | "macos";
  /** 是否存在可用图形会话（X11 / Wayland / Windows 桌面会话）。 */
  hasDisplayServer: boolean;
  /** 是否具备 ffmpeg（采集 / 编码链路）。 */
  hasFfmpeg: boolean;
  /** 是否具备硬件 H.264 编码（NVENC / VAAPI / VideoToolbox）。 */
  hasHwH264: boolean;
  /** 是否具备虚拟显示驱动（IddDriver / Linux dummy plug）。 */
  hasVirtualDisplay: boolean;
  /** 是否具备 PTY（远程终端）。 */
  hasPty: boolean;
  /** 是否具备端到端加密通道（ECDH P-256 + AES-256-GCM）。 */
  hasE2ee: boolean;
  /** 是否具备中转 / 隧道链路。 */
  hasTunnel: boolean;
  /** 是否启用会话录制器（审计合规）。 */
  hasRecorder: boolean;
}/** 能力表版本号（对齐 UU 4.50 的 45 项受控能力）。 */
export const ABILITY_MAP_VERSION = "6.0.0";

/** v8 扩展能力表版本（Wave 2B 引擎在受控端真实落地后新增的叠加能力）。
 *  基础 45 项表保持冻结（v7 测试契约：总数/版本/分类计数不变），v8 键经
 *  `buildV8ExtensionAbilities` 独立通道下发。 */
export const V8_ABILITY_MAP_VERSION = "8.0.0";

/**
 * v8 扩展能力描述符：Wave 2B 引擎（文件管理器 / PTY mux v2 / Codec+FEC /
 * 光标输入 / 音频 EDID 外设 / host-daemon / 插件 SDK）在受控端真实落地后的
 * 叠加能力键。与 UU 45 项规范表正交，不影响 `buildControlledAbilityMap`
 * 的 45 项结果与 `negotiateSessionAbilities` 语义。
 */
export interface V8ExtensionAbility {
  key: string;
  category: AbilityCategory;
  minVersion: string;
  supported: boolean;
  reason?: string;
  enhanced?: boolean;
}

/** v8 扩展能力的宿主信号（由 agent 探测后注入；缺省全关，引擎就绪才置真）。 */
export interface V8HostRuntimeSignals {
  hasParallelTransfer?: boolean;
  hasPtyMuxV2?: boolean;
  hasRtxFec?: boolean;
  hasCodecNegotiation?: boolean;
  hasAbrV2?: boolean;
  hasCursorShape?: boolean;
  hasInputModes?: boolean;
  hasRumble?: boolean;
  hasMicMixer?: boolean;
  hasEdidProfiles?: boolean;
  hasPeripheralBroker?: boolean;
  hasTaskManager?: boolean;
  hasGuestAssist?: boolean;
  hasAppCatalog?: boolean;
  hasZeroTrustRekey?: boolean;
  hasPluginSdk?: boolean;
}

export const V8_EXTENSION_ABILITIES: readonly {
  key: string;
  category: AbilityCategory;
  minVersion: string;
  signal: keyof V8HostRuntimeSignals;
  reason: string;
}[] = Object.freeze([
  { key: "pad_touch", category: "input", minVersion: "8.0.0", signal: "hasInputModes", reason: "未启用 v8 输入模式引擎（InputModeEngine）" },
  { key: "virtual_mouse", category: "input", minVersion: "8.0.0", signal: "hasInputModes", reason: "未启用 v8 输入模式引擎（InputModeEngine）" },
  { key: "simulate_mouse", category: "input", minVersion: "8.0.0", signal: "hasInputModes", reason: "未启用 v8 输入模式引擎（InputModeEngine）" },
  { key: "smart_mouse", category: "input", minVersion: "8.0.0", signal: "hasInputModes", reason: "未启用 v8 输入模式引擎（InputModeEngine）" },
  { key: "hardware_cursor", category: "input", minVersion: "8.0.0", signal: "hasCursorShape", reason: "未启用硬件光标形状通道（CursorShapeChannel）" },
  { key: "gamepad_rumble", category: "input", minVersion: "8.0.0", signal: "hasRumble", reason: "未启用手柄震动路由器（GamepadRumbleRouter）" },
  { key: "file_trans_v4", category: "peripheral", minVersion: "8.0.0", signal: "hasParallelTransfer", reason: "未启用并行传输引擎（ParallelTransferEngine）" },
  { key: "remote_file_manager", category: "peripheral", minVersion: "8.0.0", signal: "hasParallelTransfer", reason: "未启用并行传输引擎（ParallelTransferEngine）" },
  { key: "device_task_manager", category: "ops", minVersion: "8.0.0", signal: "hasTaskManager", reason: "未启用远程任务管理器（RemoteProcessManager）" },
  { key: "remote_terminal_mux", category: "ops", minVersion: "8.0.0", signal: "hasPtyMuxV2", reason: "未启用多窗格 PTY mux v2（PtyMuxV2）" },
  { key: "mic_redirect", category: "peripheral", minVersion: "8.0.0", signal: "hasMicMixer", reason: "未启用双向音频混音器（BidirectionalAudioMixer）" },
  { key: "audio_mixer", category: "peripheral", minVersion: "8.0.0", signal: "hasMicMixer", reason: "未启用双向音频混音器（BidirectionalAudioMixer）" },
  { key: "edid_display_profiles", category: "video", minVersion: "8.0.0", signal: "hasEdidProfiles", reason: "未启用 EDID 显示配置管理器（EdidDisplayProfileManager）" },
  { key: "peripheral_redirect", category: "peripheral", minVersion: "8.0.0", signal: "hasPeripheralBroker", reason: "未启用外设重定向代理（PeripheralRedirectBroker）" },
  { key: "codec_negotiation", category: "video", minVersion: "8.0.0", signal: "hasCodecNegotiation", reason: "未启用多编码协商（CodecNegotiator）" },
  { key: "fec_rtx", category: "video", minVersion: "8.0.0", signal: "hasRtxFec", reason: "未启用 RTX/FEC 引擎（RtxPacketRing / XorFecEngine）" },
  { key: "abr_v2", category: "video", minVersion: "8.0.0", signal: "hasAbrV2", reason: "未启用 ABR v2 控制器（BitrateAbrV2）" },
  { key: "guest_assist", category: "session", minVersion: "8.0.0", signal: "hasGuestAssist", reason: "未启用访客快速协助通道（Guest Quick-Assist）" },
  { key: "app_catalog", category: "session", minVersion: "8.0.0", signal: "hasAppCatalog", reason: "未启用应用目录（App Catalog）" },
  { key: "zero_trust_rekey", category: "session", minVersion: "8.0.0", signal: "hasZeroTrustRekey", reason: "未启用零信任重协商（HKDF E2EE rekey）" },
  { key: "plugin_sdk", category: "ops", minVersion: "8.0.0", signal: "hasPluginSdk", reason: "未启用插件宿主（PluginHost）" },
] as const);

/** 规范能力总数（UU Remote 4.50 platform=1 档）。 */
export const UU_ABILITY_COUNT = 45;

/** 分类固定顺序（下发时保持与 UU 能力表一致的分组次序）。 */
export const ABILITY_CATEGORY_ORDER: readonly AbilityCategory[] = Object.freeze([
  "video",
  "input",
  "session",
  "peripheral",
  "ops",
] as const);

/** UU 规范能力的声明式规则（含依赖信号与不支持原因）。 */
export interface UUCanonicalAbility {
  /** 能力键，与 UU 能力表 feature key 一致。 */
  readonly key: string;
  /** 所属分类。 */
  readonly category: AbilityCategory;
  /** UU 首版版本。 */
  readonly minVersion: string;
  /** UU 升级替换版本（可选）。 */
  readonly finalVersion?: string;
  /** 必须全部为真的宿主信号。 */
  readonly requires: readonly (keyof HostRuntimeSignals)[];
  /** 限定平台（缺省表示全平台）。 */
  readonly platforms?: readonly HostRuntimeSignals["platform"][];
  /** 信号缺失时的中文原因。 */
  readonly reason: string;
  /** 平台不符时的中文原因（缺省复用 reason）。 */
  readonly platformReason?: string;
  readonly enhancement?: {
    readonly signal: keyof HostRuntimeSignals;
    readonly note: string;
  };
  /** 宿主无法实现（依赖 OS 内核驱动等），恒为不支持。 */
  readonly alwaysUnsupported?: boolean;
}

/**
 * 45 项 UU Remote 4.50 规范受控能力。
 * 分组：video 12 / input 10 / session 10 / peripheral 8 / ops 5 = 45。
 */
export const UU_CANONICAL_ABILITIES: readonly UUCanonicalAbility[] = Object.freeze([
  // --- video：画面与码流（12） ---
  {
    key: "full_screen",
    category: "video",
    minVersion: "1.0.0",
    requires: ["hasDisplayServer"],
    reason: "缺少可用的图形会话，无法建立全屏串流",
  },
  {
    key: "desktop_display",
    category: "video",
    minVersion: "1.0.0",
    requires: ["hasDisplayServer", "hasFfmpeg"],
    reason: "缺少图形会话或 ffmpeg，无法采集桌面画面",
  },
  {
    key: "windows_display",
    category: "video",
    minVersion: "1.0.0",
    requires: ["hasDisplayServer"],
    platforms: ["windows"],
    reason: "Windows 桌面采集后端未就绪",
    platformReason: "仅在 Windows 平台提供桌面特化采集后端",
  },
  {
    key: "virtual_display",
    category: "video",
    minVersion: "1.2.0",
    requires: ["hasVirtualDisplay"],
    reason: "未检测到虚拟显示驱动（IddDriver / Linux dummy plug）",
  },
  {
    key: "monitor_power_off",
    category: "video",
    minVersion: "1.1.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，无法下发 DPMS 熄屏指令",
  },
  {
    key: "privacy_screen",
    category: "video",
    minVersion: "1.3.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，无法渲染隐私屏保 / 防窥画面",
  },
  {
    key: "adaptive_resolution",
    category: "video",
    minVersion: "1.2.0",
    requires: ["hasDisplayServer", "hasFfmpeg"],
    reason: "缺少图形会话或编码链路，无法跟随被控端分辨率",
  },
  {
    key: "adaptive_bitrate",
    category: "video",
    minVersion: "1.2.0",
    requires: ["hasFfmpeg"],
    reason: "缺少 ffmpeg 编码链路，无法进行码率自适应",
    enhancement: { signal: "hasHwH264", note: "硬件编码时闭环收敛更快" },
  },
  {
    key: "auto_quality",
    category: "video",
    minVersion: "1.0.0",
    requires: ["hasFfmpeg"],
    reason: "缺少编码器，无法自动切换画质档位",
  },
  {
    key: "frame_rate_adapt",
    category: "video",
    minVersion: "1.1.0",
    requires: ["hasFfmpeg"],
    reason: "缺少编码器，无法自适应帧率档位",
    enhancement: { signal: "hasHwH264", note: "硬件编码可稳定 144fps 档位" },
  },
  {
    key: "low_latency_mode",
    category: "video",
    minVersion: "1.3.0",
    requires: ["hasFfmpeg"],
    reason: "缺少编码器，无法启用低延迟键鼠优先通道",
    enhancement: { signal: "hasE2ee", note: "E2EE 通道下键鼠包优先转发" },
  },
  {
    key: "high_quality_mode",
    category: "video",
    minVersion: "1.4.0",
    requires: ["hasFfmpeg"],
    reason: "缺少编码器，无法启用原画 / 超清档位",
    enhancement: { signal: "hasHwH264", note: "硬件编码支撑原画高码率" },
  },

  // --- input：交互与输入（10） ---
  {
    key: "keyboard_mapping",
    category: "input",
    minVersion: "1.0.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，无法注入按键映射事件",
  },
  {
    key: "virtual_keyboard",
    category: "input",
    minVersion: "1.1.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，无法下发虚拟键盘输入",
  },
  {
    key: "gamepad_support",
    category: "input",
    minVersion: "1.2.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话；手柄映射还需平台虚拟手柄驱动（Windows: ViGEmBus）",
  },
  {
    key: "touch_gesture",
    category: "input",
    minVersion: "1.5.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，无法接收触控 / 批注手势",
  },
  {
    key: "stylus_support",
    category: "input",
    minVersion: "1.6.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话；手写笔还需平台触控驱动栈支持",
  },
  {
    key: "mouse_precision",
    category: "input",
    minVersion: "1.3.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，无法进入指针锁定模式",
  },
  {
    key: "clipboard_sync",
    category: "input",
    minVersion: "1.0.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，剪贴板同步通道不可用",
  },
  {
    key: "clipboard_image",
    category: "input",
    minVersion: "1.4.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，无法同步图片剪贴板",
  },
  {
    key: "scroll_direction_lock",
    category: "input",
    minVersion: "1.7.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，无法锁定滚动方向",
  },
  {
    key: "tablet_mode",
    category: "input",
    minVersion: "1.5.0",
    requires: ["hasDisplayServer"],
    reason: "缺少图形会话，无法切换平板触控模式",
  },

  // --- session：会话与远控（10） ---
  {
    key: "wake_on_lan",
    category: "session",
    minVersion: "1.2.0",
    requires: [],
    reason: "",
  },
  {
    key: "remote_boot_password",
    category: "session",
    minVersion: "1.3.0",
    requires: ["hasE2ee"],
    reason: "缺少端到端加密通道，不能注入开机密码凭据",
  },
  {
    key: "multi_session",
    category: "session",
    minVersion: "1.4.0",
    requires: [],
    reason: "",
  },
  {
    key: "session_relay",
    category: "session",
    minVersion: "1.0.0",
    requires: ["hasTunnel"],
    reason: "缺少中转 / 隧道链路，无法建立安全中转",
    enhancement: { signal: "hasE2ee", note: "零知识 E2EE 中转" },
  },
  {
    key: "qos_acceleration",
    category: "session",
    minVersion: "3.1.0",
    requires: ["hasTunnel"],
    reason: "缺少中转链路，无法发起 QoS 加速",
    enhancement: { signal: "hasE2ee", note: "加速通道叠加 E2EE" },
  },
  {
    key: "bandwidth_opt",
    category: "session",
    minVersion: "2.0.0",
    requires: ["hasFfmpeg"],
    reason: "缺少编码链路，无法进行省流优化",
  },
  {
    key: "latency_monitor",
    category: "session",
    minVersion: "3.1.0",
    requires: [],
    reason: "",
  },
  {
    key: "device_perf_limit",
    category: "session",
    minVersion: "2.1.0",
    requires: ["hasFfmpeg"],
    reason: "缺少编码器，无法执行性能受限降质",
  },
  {
    key: "auto_reconnect",
    category: "session",
    minVersion: "1.5.0",
    requires: [],
    reason: "",
  },
  {
    key: "device_lock",
    category: "session",
    minVersion: "1.6.0",
    requires: [],
    reason: "",
  },

  // --- peripheral：外设与文件（8） ---
  {
    key: "file_transfer",
    category: "peripheral",
    minVersion: "2.5.0",
    requires: [],
    reason: "",
    enhancement: { signal: "hasE2ee", note: "分片传输叠加 E2EE 加密" },
  },
  {
    key: "file_transfer_pause",
    category: "peripheral",
    minVersion: "2.6.0",
    requires: [],
    reason: "",
  },
  {
    key: "file_transfer_resume",
    category: "peripheral",
    minVersion: "2.6.0",
    requires: [],
    reason: "",
  },
  {
    key: "clipboard_file",
    category: "peripheral",
    minVersion: "2.7.0",
    requires: [],
    reason: "",
    enhancement: { signal: "hasE2ee", note: "文件级剪贴板复用 file.offer" },
  },
  {
    key: "remote_print",
    category: "peripheral",
    minVersion: "2.8.0",
    requires: [],
    alwaysUnsupported: true,
    reason: "需操作系统内核驱动支持",
  },
  {
    key: "usb_redirection",
    category: "peripheral",
    minVersion: "1.8.0",
    requires: [],
    alwaysUnsupported: true,
    reason: "需操作系统内核驱动支持",
  },
  {
    key: "serial_port",
    category: "peripheral",
    minVersion: "1.8.0",
    requires: [],
    alwaysUnsupported: true,
    reason: "需操作系统内核驱动支持",
  },
  {
    key: "gamepad_haptic",
    category: "peripheral",
    minVersion: "1.7.0",
    requires: ["hasDisplayServer"],
    platforms: ["windows"],
    reason: "手柄震动回传需平台虚拟手柄驱动（ViGEmBus）支持",
    platformReason: "仅在 Windows 平台提供手柄震动回传",
  },

  // --- ops：运维与诊断（5） ---
  {
    key: "remote_update",
    category: "ops",
    minVersion: "2.5.0",
    requires: ["hasTunnel"],
    reason: "缺少中转链路，无法执行被控端远程升级",
  },
  {
    key: "headless_monitor",
    category: "ops",
    minVersion: "1.2.0",
    requires: ["hasVirtualDisplay"],
    reason: "无头模式依赖虚拟显示栈",
  },
  {
    key: "remote_terminal",
    category: "ops",
    minVersion: "1.9.0",
    requires: ["hasPty"],
    reason: "缺少 PTY，无法开启远程终端",
  },
  {
    key: "session_recording",
    category: "ops",
    minVersion: "2.2.0",
    requires: ["hasRecorder"],
    reason: "未启用会话录制器",
  },
  {
    key: "qos_diagnostics",
    category: "ops",
    minVersion: "3.1.0",
    requires: [],
    reason: "",
  },
]);

/** 按分类归组的规范能力键（派生自已冻结的规范表）。 */
export const UU_ABILITY_KEYS_BY_CATEGORY: Readonly<Record<AbilityCategory, readonly string[]>> =
  Object.freeze(
    ABILITY_CATEGORY_ORDER.reduce(
      (acc, category) => {
        acc[category] = Object.freeze(
          UU_CANONICAL_ABILITIES.filter((a) => a.category === category).map((a) => a.key),
        );
        return acc;
      },
      {} as Record<AbilityCategory, readonly string[]>,
    ),
  );/** 协商结果：宿主能力映射。 */
export interface ControlledAbilityMap {
  /** 能力表版本。 */
  version: string;
  /** 宿主平台。 */
  platform: HostRuntimeSignals["platform"];
  /** 规范能力总数（恒为 45）。 */
  total: number;
  /** supported === true 的数量。 */
  supportedCount: number;
  /** 逐能力描述符。 */
  abilities: Record<string, AbilityDescriptor>;
  /** 分类汇总。 */
  summaryByCategory: Record<AbilityCategory, { total: number; supported: number }>;
}

/** 会话能力协商结果。 */
export interface SessionNegotiationResult {
  /** 宿主支持、可启用的能力键。 */
  enabled: string[];
  /** 被拒绝的能力键及中文原因。 */
  unsupported: Array<{ key: string; reason: string }>;
}

/** 判定单条能力在当前宿主信号下是否可用。 */
function evaluateAbility(
  ability: UUCanonicalAbility,
  signals: HostRuntimeSignals,
): { supported: boolean; reason?: string; enhanced: boolean } {
  const platformOk = !ability.platforms || ability.platforms.includes(signals.platform);
  const missing = ability.requires.filter((signal) => !Boolean(signals[signal]));
  const supported = !ability.alwaysUnsupported && platformOk && missing.length === 0;

  let reason: string | undefined;
  if (!supported) {
    reason = !platformOk && ability.platformReason ? ability.platformReason : ability.reason;
  }

  const enhanced = supported && Boolean(ability.enhancement && signals[ability.enhancement.signal]);
  return { supported, reason, enhanced };
}

/**
 * 依据宿主运行时信号构建 45 项受控能力映射。
 *
 * @param signals agent 探测出的宿主运行时信号
 * @returns 带版本、平台、总数、逐能力描述符与分类汇总的能力表
 */
export function buildControlledAbilityMap(signals: HostRuntimeSignals): ControlledAbilityMap {
  const abilities: Record<string, AbilityDescriptor> = {};
  const summaryByCategory = ABILITY_CATEGORY_ORDER.reduce(
    (acc, category) => {
      acc[category] = { total: 0, supported: 0 };
      return acc;
    },
    {} as Record<AbilityCategory, { total: number; supported: number }>,
  );

  let supportedCount = 0;
  for (const ability of UU_CANONICAL_ABILITIES) {
    const { supported, reason, enhanced } = evaluateAbility(ability, signals);
    const bucket = summaryByCategory[ability.category];
    bucket.total += 1;
    if (supported) {
      supportedCount += 1;
      bucket.supported += 1;
    }

    const descriptor: AbilityDescriptor = {
      key: ability.key,
      category: ability.category,
      minVersion: ability.minVersion,
      supported,
    };
    if (ability.finalVersion !== undefined) descriptor.finalVersion = ability.finalVersion;
    if (!supported && reason) descriptor.reason = reason;
    if (ability.enhancement !== undefined) descriptor.enhanced = enhanced;
    abilities[ability.key] = descriptor;
  }

  return {
    version: ABILITY_MAP_VERSION,
    platform: signals.platform,
    total: UU_ABILITY_COUNT,
    supportedCount,
    abilities,
    summaryByCategory,
  };
}

/**
 * 转为扁平布尔表，向后兼容 `capabilities.report.abilities`。
 *
 * @param map 协商后的能力表（或直接的描述符字典）
 * @returns `Record<string, boolean>`
 */
export function toBooleanAbilityRecord(
  map: ControlledAbilityMap | Record<string, AbilityDescriptor>,
): Record<string, boolean> {
  const source: Record<string, AbilityDescriptor> =
    map && typeof map === "object" && "abilities" in map && typeof (map as ControlledAbilityMap).total === "number"
      ? (map as ControlledAbilityMap).abilities
      : (map as Record<string, AbilityDescriptor>);
  const out: Record<string, boolean> = {};
  for (const [key, descriptor] of Object.entries(source)) {
    out[key] = Boolean(descriptor && descriptor.supported);
  }
  return out;
}

/**
 * 会话能力协商：控制端请求的能力子集 vs 宿主能力表。
 *
 * - 请求键在规范表内且宿主支持 → `enabled`
 * - 请求键不在规范表（45 项）内 → `unsupported`（未知能力键）
 * - 请求键在规范表内但宿主不支持 → `unsupported`（携带宿主给出的中文原因）
 * - 请求键在规范表内但宿主能力表缺失该条目 → `unsupported`（能力表不完整）
 *
 * 保持请求顺序并对重复键去重。
 */
export function negotiateSessionAbilities(
  hostMap: ControlledAbilityMap | null | undefined,
  clientRequestedKeys: readonly string[],
): SessionNegotiationResult {
  const abilities: Record<string, AbilityDescriptor> =
    hostMap && typeof hostMap === "object" && "abilities" in hostMap ? hostMap.abilities : {};

  const enabled: string[] = [];
  const unsupported: Array<{ key: string; reason: string }> = [];
  const seen = new Set<string>();

  for (const key of clientRequestedKeys ?? []) {
    if (seen.has(key)) continue;
    seen.add(key);

    const descriptor = abilities[key];
    if (!descriptor) {
      unsupported.push({
        key,
        reason: `未知能力键：${key} 不在 YoYoRemote 受控能力表（45 项）中`,
      });
      continue;
    }
    if (!descriptor.supported) {
      unsupported.push({
        key,
        reason: descriptor.reason ?? `能力 ${key} 在当前宿主运行时不可用`,
      });
      continue;
    }
    enabled.push(key);
  }

  return { enabled, unsupported };
}

/** v8 扩展能力表：键 -> 描述符（key/category/minVersion/supported/reason?）。 */
export type V8ExtensionAbilityRecord = Record<string, V8ExtensionAbility>;

/**
 * 依据 v8 宿主信号构建扩展能力表。基础 45 项表不受影响；本表只含 Wave 2B
 * 引擎落地后新增的 21 项能力，未就绪的引擎以中文原因如实上报不支持。
 */
export function buildV8ExtensionAbilities(
  signals: V8HostRuntimeSignals = {},
): V8ExtensionAbilityRecord {
  const out: V8ExtensionAbilityRecord = {};
  for (const def of V8_EXTENSION_ABILITIES) {
    const supported = Boolean(signals[def.signal]);
    out[def.key] = {
      key: def.key,
      category: def.category,
      minVersion: def.minVersion,
      supported,
      ...(supported ? {} : { reason: def.reason }),
    };
  }
  return out;
}

/** v8 扩展能力键 -> 布尔的扁平表（与 45 项布尔表合并下发）。 */
export function toV8ExtensionBooleanRecord(
  signals: V8HostRuntimeSignals = {},
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const def of V8_EXTENSION_ABILITIES) out[def.key] = Boolean(signals[def.signal]);
  return out;
}

/**
 * v8 扩展能力会话协商：与 45 项协商同语义（保持顺序、去重、中文原因），
 * 但只认 v8 扩展键；未知键给出明确的中文拒绝原因。入参既可为信号对象，
 * 也可为已构建的扩展能力表。
 */
export function negotiateV8ExtensionAbilities(
  signals: V8HostRuntimeSignals | V8ExtensionAbilityRecord | null | undefined,
  clientRequestedKeys: readonly string[],
): SessionNegotiationResult {
  const isRecord =
    signals !== null &&
    signals !== undefined &&
    typeof signals === "object" &&
    V8_EXTENSION_ABILITIES.some((d) => d.key in (signals as object));
  const record: V8ExtensionAbilityRecord = isRecord
    ? (signals as V8ExtensionAbilityRecord)
    : buildV8ExtensionAbilities((signals ?? {}) as V8HostRuntimeSignals);
  const enabled: string[] = [];
  const unsupported: Array<{ key: string; reason: string }> = [];
  const seen = new Set<string>();
  for (const key of clientRequestedKeys ?? []) {
    if (seen.has(key)) continue;
    seen.add(key);
    const descriptor = record[key];
    if (!descriptor) {
      unsupported.push({ key, reason: `未知 v8 扩展能力键：${key} 不在受控端 v8 扩展能力表中` });
      continue;
    }
    if (!descriptor.supported) {
      unsupported.push({ key, reason: descriptor.reason ?? `能力 ${key} 在当前宿主运行时不可用` });
      continue;
    }
    enabled.push(key);
  }
  return { enabled, unsupported };
}