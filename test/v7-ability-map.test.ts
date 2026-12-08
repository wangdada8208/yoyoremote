/**
 * v7 45 项 UU 受控能力映射与平台协商引擎测试。
 *
 * 覆盖：45 项唯一规范能力与分类总数（12/10/10/8/5）、Linux/Windows/macOS
 * 平台差异（windows_display 仅 Windows 为真）、无头 Linux 的 headless_monitor /
 * virtual_display 准确性、supportedCount 与实际 supported === true 条目一致、
 * toBooleanAbilityRecord 与 negotiateSessionAbilities（含未知键与不支持键的
 * 明确中文原因）。
 *
 * Run via: node --test test/v7-ability-map.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  UU_CANONICAL_ABILITIES,
  UU_ABILITY_KEYS_BY_CATEGORY,
  ABILITY_CATEGORY_ORDER,
  ABILITY_MAP_VERSION,
  UU_ABILITY_COUNT,
  buildControlledAbilityMap,
  toBooleanAbilityRecord,
  negotiateSessionAbilities,
} from "../packages/agent/src/ability-map.ts";
import type { HostRuntimeSignals } from "../packages/agent/src/ability-map.ts";

/** 构造运行时信号：默认全关，按需打开。 */
function signals(over: Partial<HostRuntimeSignals> = {}): HostRuntimeSignals {
  return {
    platform: "linux",
    hasDisplayServer: false,
    hasFfmpeg: false,
    hasHwH264: false,
    hasVirtualDisplay: false,
    hasPty: false,
    hasE2ee: false,
    hasTunnel: false,
    hasRecorder: false,
    ...over,
  };
}

/** 完整桌面 Linux 主机。 */
const FULL_LINUX = signals({
  platform: "linux",
  hasDisplayServer: true,
  hasFfmpeg: true,
  hasHwH264: true,
  hasVirtualDisplay: true,
  hasPty: true,
  hasE2ee: true,
  hasTunnel: true,
  hasRecorder: true,
});

/** 无头 Linux 主机（无显示服务、无虚拟显示器）。 */
const HEADLESS_LINUX = signals({
  platform: "linux",
  hasDisplayServer: false,
  hasFfmpeg: false,
  hasHwH264: false,
  hasVirtualDisplay: false,
  hasPty: true,
  hasE2ee: true,
  hasTunnel: true,
  hasRecorder: true,
});

/** 完整 Windows / macOS 主机。 */
const FULL_WINDOWS = signals({
  platform: "windows",
  hasDisplayServer: true,
  hasFfmpeg: true,
  hasHwH264: true,
  hasVirtualDisplay: true,
  hasPty: true,
  hasE2ee: true,
  hasTunnel: true,
  hasRecorder: true,
});

const FULL_MACOS = signals({
  platform: "macos",
  hasDisplayServer: true,
  hasFfmpeg: true,
  hasHwH264: true,
  hasVirtualDisplay: true,
  hasPty: true,
  hasE2ee: true,
  hasTunnel: true,
  hasRecorder: true,
});

/** 文档记录的 45 项能力键。 */
const DOCUMENTED_KEYS = [
  "full_screen", "desktop_display", "windows_display", "virtual_display", "monitor_power_off",
  "privacy_screen", "adaptive_resolution", "adaptive_bitrate", "auto_quality", "frame_rate_adapt",
  "low_latency_mode", "high_quality_mode", "keyboard_mapping", "virtual_keyboard", "gamepad_support",
  "touch_gesture", "stylus_support", "mouse_precision", "clipboard_sync", "clipboard_image",
  "scroll_direction_lock", "tablet_mode", "wake_on_lan", "remote_boot_password", "multi_session",
  "session_relay", "qos_acceleration", "bandwidth_opt", "latency_monitor", "device_perf_limit",
  "auto_reconnect", "device_lock", "file_transfer", "file_transfer_pause", "file_transfer_resume",
  "clipboard_file", "remote_print", "usb_redirection", "serial_port", "gamepad_haptic",
  "remote_update", "headless_monitor", "remote_terminal", "session_recording", "qos_diagnostics",
];

/** 非 Windows 平台不可能为真的能力。 */
const NON_WINDOWS_ONLY = ["windows_display", "remote_print", "usb_redirection", "serial_port", "gamepad_haptic"];

function countByCategory() {
  const out: Record<string, number> = {};
  for (const a of UU_CANONICAL_ABILITIES) out[a.category] = (out[a.category] ?? 0) + 1;
  return out;
}

// --- 1. 45 项唯一规范能力与分类总数 ---------------------------------------
test("canonical map holds exactly 45 unique UU abilities", () => {
  assert.equal(UU_CANONICAL_ABILITIES.length, 45);
  assert.equal(UU_ABILITY_COUNT, 45);
  const keys = UU_CANONICAL_ABILITIES.map((a) => a.key);
  assert.equal(new Set(keys).size, 45, "ability keys must be unique");
});

test("category totals are 12/10/10/8/5", () => {
  const counts = countByCategory();
  assert.deepEqual(counts, { video: 12, input: 10, session: 10, peripheral: 8, ops: 5 });
  const sum = Object.values(counts).reduce((a, b) => a + b, 0);
  assert.equal(sum, 45);
});

test("every ability carries a semver minVersion and a valid category", () => {
  const categories = new Set<string>(ABILITY_CATEGORY_ORDER);
  for (const a of UU_CANONICAL_ABILITIES) {
    assert.match(a.minVersion, /^\d+\.\d+\.\d+$/, `${a.key} needs a semver minVersion`);
    assert.ok(categories.has(a.category), `${a.key} has an unknown category`);
    if (a.finalVersion !== undefined) assert.match(a.finalVersion, /^\d+\.\d+\.\d+$/);
  }
});

test("UU_ABILITY_KEYS_BY_CATEGORY mirrors the canonical table", () => {
  assert.deepEqual(ABILITY_CATEGORY_ORDER, ["video", "input", "session", "peripheral", "ops"]);
  for (const category of ABILITY_CATEGORY_ORDER) {
    const fromKeys = UU_ABILITY_KEYS_BY_CATEGORY[category];
    const fromTable = UU_CANONICAL_ABILITIES.filter((a) => a.category === category).map((a) => a.key);
    assert.deepEqual([...fromKeys], fromTable, `key list mismatch for ${category}`);
  }
});

test("canonical table covers the documented UU feature set", () => {
  const keys = new Set(UU_CANONICAL_ABILITIES.map((a) => a.key));
  assert.equal(DOCUMENTED_KEYS.length, 45);
  for (const key of DOCUMENTED_KEYS) assert.ok(keys.has(key), `missing canonical ability: ${key}`);
});

// --- 2. 平台差异 ------------------------------------------------------------
test("windows_display is true only on Windows", () => {
  const linux = buildControlledAbilityMap(signals({ platform: "linux", hasDisplayServer: true }));
  const windows = buildControlledAbilityMap(signals({ platform: "windows", hasDisplayServer: true }));
  const macos = buildControlledAbilityMap(signals({ platform: "macos", hasDisplayServer: true }));

  assert.equal(linux.abilities.windows_display.supported, false);
  assert.equal(macos.abilities.windows_display.supported, false);
  assert.equal(windows.abilities.windows_display.supported, true);
  assert.ok(linux.abilities.windows_display.reason, "unsupported platform needs a reason");

  // 关闭图形会话时，即便在 Windows 上也不可用。
  const windowsHeadless = buildControlledAbilityMap(signals({ platform: "windows", hasDisplayServer: false }));
  assert.equal(windowsHeadless.abilities.windows_display.supported, false);
});

test("platform differences: Linux / Windows / macOS capability sets", () => {
  const linux = buildControlledAbilityMap(FULL_LINUX);
  const windows = buildControlledAbilityMap(FULL_WINDOWS);
  const macos = buildControlledAbilityMap(FULL_MACOS);

  // 三平台都支持的核心能力。
  for (const map of [linux, windows, macos]) {
    assert.equal(map.abilities.desktop_display.supported, true);
    assert.equal(map.abilities.keyboard_mapping.supported, true);
  }

  // Windows 独占：windows_display。
  assert.equal(windows.abilities.windows_display.supported, true);
  assert.ok(windows.supportedCount > linux.supportedCount);
  assert.ok(windows.supportedCount > macos.supportedCount);
  assert.notEqual(linux.supportedCount, windows.supportedCount);
});

test("unsupported abilities always carry a Chinese reason", () => {
  const map = buildControlledAbilityMap(signals({ platform: "linux" }));
  for (const [key, descriptor] of Object.entries(map.abilities)) {
    if (!descriptor.supported) {
      assert.ok(descriptor.reason && descriptor.reason.length > 0, `${key} lacks a reason`);
      assert.match(descriptor.reason, /[\u4e00-\u9fa5]/, `${key} reason should be Chinese`);
    } else {
      assert.equal(descriptor.reason, undefined, `${key} should not carry a reason when supported`);
    }
  }
});

test("kernel-driver peripheral abilities are never supported", () => {
  const win = buildControlledAbilityMap(
    signals({ platform: "windows", hasDisplayServer: true, hasFfmpeg: true, hasPty: true }),
  );
  for (const key of ["remote_print", "usb_redirection", "serial_port"]) {
    const descriptor = win.abilities[key];
    assert.equal(descriptor.supported, false, `${key} must stay unsupported`);
    assert.equal(descriptor.reason, "需操作系统内核驱动支持");
  }
});

test("implemented abilities turn true when the runtime signal is present", () => {
  const map = buildControlledAbilityMap(FULL_LINUX);
  for (const key of DOCUMENTED_KEYS) {
    if (NON_WINDOWS_ONLY.includes(key)) continue;
    assert.equal(map.abilities[key].supported, true, `${key} should be supported on a full host`);
  }
});

test("enhanced flag reflects hardware / e2e enhancement signals", () => {
  const soft = buildControlledAbilityMap(
    signals({ platform: "linux", hasDisplayServer: true, hasFfmpeg: true }),
  );
  const hard = buildControlledAbilityMap(
    signals({ platform: "linux", hasDisplayServer: true, hasFfmpeg: true, hasHwH264: true }),
  );
  assert.equal(soft.abilities.adaptive_bitrate.enhanced, false);
  assert.equal(hard.abilities.adaptive_bitrate.enhanced, true);
});

// --- 3. 表结构一致性 ---------------------------------------------------------
test("map metadata is consistent with signals and the canonical table", () => {
  const map = buildControlledAbilityMap(FULL_LINUX);
  assert.equal(map.version, "6.0.0");
  assert.equal(map.version, ABILITY_MAP_VERSION);
  assert.equal(map.platform, "linux");
  assert.equal(map.total, 45);
  assert.equal(Object.keys(map.abilities).length, 45);

  const actualSupported = Object.values(map.abilities).filter((d) => d.supported).length;
  assert.equal(map.supportedCount, actualSupported);

  const catTotals: Record<string, number> = { video: 0, input: 0, session: 0, peripheral: 0, ops: 0 };
  const catSupported: Record<string, number> = { video: 0, input: 0, session: 0, peripheral: 0, ops: 0 };
  for (const d of Object.values(map.abilities)) {
    catTotals[d.category] += 1;
    if (d.supported) catSupported[d.category] += 1;
  }
  for (const category of ABILITY_CATEGORY_ORDER) {
    assert.deepEqual(map.summaryByCategory[category], {
      total: catTotals[category],
      supported: catSupported[category],
    });
  }
});

test("headless Linux without virtual display reports 0 for both virtual-display abilities", () => {
  const map = buildControlledAbilityMap(HEADLESS_LINUX);
  assert.equal(map.abilities.virtual_display.supported, false);
  assert.equal(map.abilities.headless_monitor.supported, false);

  const withVirtual = buildControlledAbilityMap(
    signals({ platform: "linux", hasDisplayServer: false, hasVirtualDisplay: true }),
  );
  assert.equal(withVirtual.abilities.virtual_display.supported, true);
  assert.equal(withVirtual.abilities.headless_monitor.supported, true);
});

test("supportedCount matches actual supported === true entries on headless Linux", () => {
  const map = buildControlledAbilityMap(HEADLESS_LINUX);
  const counted = Object.values(map.abilities).filter((d) => d.supported === true).length;
  assert.equal(map.supportedCount, counted);
  assert.ok(counted > 0);
  for (const key of ["desktop_display", "full_screen", "virtual_display", "monitor_power_off"]) {
    assert.equal(map.abilities[key].supported, false, key);
  }
});

// --- 4. 向后兼容布尔表 -------------------------------------------------------
test("toBooleanAbilityRecord flattens descriptors into booleans", () => {
  const map = buildControlledAbilityMap(FULL_WINDOWS);
  const flat = toBooleanAbilityRecord(map);
  assert.equal(typeof flat, "object");
  assert.equal(Object.keys(flat).length, 45);
  for (const [key, value] of Object.entries(flat)) {
    assert.equal(typeof value, "boolean");
    assert.equal(value, map.abilities[key].supported);
  }
  assert.equal(Object.values(flat).filter(Boolean).length, map.supportedCount);
});

test("toBooleanAbilityRecord accepts a bare descriptor record", () => {
  const flat = toBooleanAbilityRecord({
    a: { key: "a", category: "video", minVersion: "1.0.0", supported: true },
    b: { key: "b", category: "input", minVersion: "1.0.0", supported: false, reason: "无设备" },
  });
  assert.deepEqual(flat, { a: true, b: false });
});

// --- 5. 会话能力协商 ---------------------------------------------------------
test("negotiateSessionAbilities enables supported keys and rejects the rest", () => {
  const map = buildControlledAbilityMap(FULL_LINUX);
  const result = negotiateSessionAbilities(map, [
    "desktop_display",
    "windows_display",
    "keyboard_mapping",
    "remote_print",
    "not_a_real_ability",
  ]);

  assert.deepEqual(result.enabled, ["desktop_display", "keyboard_mapping"]);
  assert.deepEqual(
    result.unsupported.map((u) => u.key),
    ["windows_display", "remote_print", "not_a_real_ability"],
  );
  for (const item of result.unsupported) {
    assert.ok(item.reason.length > 0);
    assert.match(item.reason, /[\u4e00-\u9fa5]/, `${item.key} reason should be Chinese`);
  }
  const unknown = result.unsupported.find((u) => u.key === "not_a_real_ability");
  assert.ok(unknown && unknown.reason.includes("未知能力键"));
});

test("negotiateSessionAbilities dedupes and keeps request order", () => {
  const map = buildControlledAbilityMap(FULL_LINUX);
  const result = negotiateSessionAbilities(map, [
    "virtual_display",
    "desktop_display",
    "virtual_display",
  ]);
  assert.deepEqual(result.enabled, ["virtual_display", "desktop_display"]);
  assert.deepEqual(result.unsupported, []);
});

test("negotiateSessionAbilities reports unsupported reasons on a bare host", () => {
  const map = buildControlledAbilityMap(signals({ platform: "linux" }));
  const result = negotiateSessionAbilities(map, ["desktop_display", "remote_terminal"]);
  assert.deepEqual(result.enabled, []);
  assert.equal(result.unsupported.length, 2);
  assert.ok(result.unsupported[0].reason.includes("图形会话"));
});

test("negotiateSessionAbilities tolerates an empty or missing host map", () => {
  assert.deepEqual(negotiateSessionAbilities(null, ["desktop_display"]), {
    enabled: [],
    unsupported: [
      {
        key: "desktop_display",
        reason: "未知能力键：desktop_display 不在 UU Remote 4.50 受控能力表（45 项）中",
      },
    ],
  });
  assert.deepEqual(negotiateSessionAbilities(undefined, []), { enabled: [], unsupported: [] });
});

test("negotiateSessionAbilities only ever enables canonical abilities", () => {
  const map = buildControlledAbilityMap(FULL_LINUX);
  const canonical = new Set(UU_CANONICAL_ABILITIES.map((a) => a.key));
  const result = negotiateSessionAbilities(map, UU_CANONICAL_ABILITIES.map((a) => a.key));
  assert.equal(result.enabled.length + result.unsupported.length, 45);
  for (const key of result.enabled) assert.ok(canonical.has(key));
  for (const item of result.unsupported) assert.ok(canonical.has(item.key));
});
