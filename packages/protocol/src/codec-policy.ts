/**
 * v4 declarative codec-policy engine.
 *
 * Clean-room architecture mirroring UU Remote 4.50's `streamer-config.json`
 * 3-tuple matcher (roles x platforms x hardware predicates), as documented in
 * `docs/re-deep-audit-v3.md` §2.1. The downgrade chain is expressed as a
 * declarative state machine over `codec-policy.json` so it can be shipped or
 * overridden remotely without code changes.
 *
 * Also exports the graded disconnect reason taxonomy (Iteration 4 P1 item 5
 * in the audit doc: "断言语义分级").
 *
 * Loads the JSON default policy with readFileSync(new URL(...)) so it runs
 * under Node 22+ native TS type-stripping WITHOUT experimental JSON import
 * assertions.
 */
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// Policy schema
// ---------------------------------------------------------------------------

/** Base 3-tuple matcher shared by every rule section (roles x platforms x HW). */
export interface CodecPolicyRuleBase {
  /** Rule identifier (stable for telemetry / remote rule deprecation). */
  id?: string;
  /** Whether the rule is active. Defaults to true when omitted. */
  enable?: boolean;
  /** Roles this rule applies to. Empty/omitted = any role. */
  roles?: string[];
  /** Platforms this rule applies to. Empty/omitted = any platform. */
  platforms?: string[];
  /** Free-form reason for the decision (surfaced in diagnostics). */
  reason?: string;
}

/** disable_h265_codec: regex blacklist of GPU names. */
export interface CodecPolicyRule extends CodecPolicyRuleBase {
  /** Regex patterns matched (case-insensitive) against the GPU name. */
  graphic_cards?: string[];
}

/** set_max_decoder_cap: per-model resolution/fps ceiling. */
export interface MaxDecoderCapRule extends CodecPolicyRuleBase {
  brands?: string[];
  models?: string[];
  max_width?: number;
  max_height?: number;
  max_fps?: number;
}

/** force_software_decoder: driver-year fuse and unstable driver families. */
export interface ForceSoftwareDecoderRule extends CodecPolicyRuleBase {
  /** Inclusive upper cutoffs for driver year (e.g. ["2024"] -> year <= 2024). */
  driver_date_year_upper?: string[];
  /** Regex patterns matched (case-insensitive) against the driver family. */
  driver_families?: string[];
}

/** prefer_tile_diff: YoYoRemote surpass rule (SIMD dirty-rect over SW H.264). */
export interface PreferTileDiffRule extends CodecPolicyRuleBase {
  /** Prefer tile when CPU cores <= this value. */
  max_cpu_cores?: number;
  /** Prefer tile when the host is headless. */
  headless?: boolean;
  /** When false, prefer tile if the host lacks HW H.264 (hasHwH264 === false). */
  require_hw_h264?: boolean;
  /** Codec to prefer when triggered. */
  prefer?: string;
}

export interface CodecPolicyConfig {
  version: number;
  disable_h265_codec?: CodecPolicyRule[];
  set_max_decoder_cap?: MaxDecoderCapRule[];
  force_software_decoder?: ForceSoftwareDecoderRule[];
  prefer_tile_diff?: PreferTileDiffRule[];
}

// ---------------------------------------------------------------------------
// Runtime profile & decision types
// ---------------------------------------------------------------------------

export interface HardwareProfile {
  role: "controller" | "controlled";
  platform: "windows" | "linux" | "macos" | "android";
  gpuName?: string;
  /** Driver family string (e.g. "nvidia_legacy_4xx") for unstable-family matching. */
  driverFamily?: string;
  brand?: string;
  model?: string;
  driverYear?: number;
  cpuCores?: number;
  headless?: boolean;
  hasHwH264?: boolean;
}

export interface CodecDecision {
  preferredCodec: "h264" | "tile" | "jpeg";
  disableH265: boolean;
  forceSoftwareDecoder: boolean;
  maxDecoderCap: { maxWidth: number; maxHeight: number; maxFps: number } | null;
  matchedRules: string[];
}

// ---------------------------------------------------------------------------
// Policy loading
// ---------------------------------------------------------------------------

/** Load the default policy shipped next to this module. */
export function loadDefaultCodecPolicy(): CodecPolicyConfig {
  const raw = readFileSync(new URL("./codec-policy.json", import.meta.url), "utf8");
  return JSON.parse(raw) as CodecPolicyConfig;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

function matchesList(ruleList: string[] | undefined, value: string | undefined): boolean {
  if (!ruleList || ruleList.length === 0) return false;
  if (!value) return false;
  return ruleList.some((entry) => entry.toLowerCase() === value.toLowerCase());
}

function matchesAnyRegex(patterns: string[] | undefined, value: string | undefined): boolean {
  if (!patterns || patterns.length === 0 || !value) return false;
  return patterns.some((pattern) => {
    try {
      return new RegExp(pattern, "i").test(value);
    } catch {
      return false;
    }
  });
}

function ruleMatchesScope(
  rule: CodecPolicyRuleBase,
  profile: HardwareProfile,
): boolean {
  if (rule.enable === false) return false;
  if (rule.roles && rule.roles.length > 0 && !rule.roles.includes(profile.role)) {
    return false;
  }
  if (
    rule.platforms &&
    rule.platforms.length > 0 &&
    !rule.platforms.includes(profile.platform)
  ) {
    return false;
  }
  return true;
}

function ruleId(prefix: string, rule: CodecPolicyRuleBase, index: number): string {
  return rule.id ?? `${prefix}#${index}`;
}

/**
 * Evaluate a hardware profile against a codec policy, producing the graded
 * downgrade decision: codec preference, H.265 kill switch, software-decoder
 * fuse, and decoder ceiling.
 */
export function evaluateCodecPolicy(
  profile: HardwareProfile,
  policy: CodecPolicyConfig = loadDefaultCodecPolicy(),
): CodecDecision {
  const matchedRules: string[] = [];
  let disableH265 = false;
  let forceSoftwareDecoder = false;
  let maxDecoderCap: CodecDecision["maxDecoderCap"] = null;
  let preferTile = false;

  // 1. disable_h265_codec — regex GPU blacklist.
  for (const [index, rule] of (policy.disable_h265_codec ?? []).entries()) {
    if (!ruleMatchesScope(rule, profile)) continue;
    if (matchesAnyRegex(rule.graphic_cards, profile.gpuName)) {
      disableH265 = true;
      matchedRules.push(ruleId("disable_h265_codec", rule, index));
    }
  }

  // 2. set_max_decoder_cap — per-model ceiling; strictest cap wins.
  for (const [index, rule] of (policy.set_max_decoder_cap ?? []).entries()) {
    if (!ruleMatchesScope(rule, profile)) continue;
    // Require brand AND model when both lists are present; otherwise OR.
    const hasBrands = !!rule.brands?.length;
    const hasModels = !!rule.models?.length;
    if (hasBrands || hasModels) {
      const brandOk = !hasBrands || matchesList(rule.brands, profile.brand);
      const modelOk = !hasModels || matchesList(rule.models, profile.model);
      if (!brandOk || !modelOk) continue;
    }
    const cap = {
      maxWidth: rule.max_width ?? Number.POSITIVE_INFINITY,
      maxHeight: rule.max_height ?? Number.POSITIVE_INFINITY,
      maxFps: rule.max_fps ?? Number.POSITIVE_INFINITY,
    };
    if (!maxDecoderCap) {
      maxDecoderCap = cap;
    } else {
      maxDecoderCap = {
        maxWidth: Math.min(maxDecoderCap.maxWidth, cap.maxWidth),
        maxHeight: Math.min(maxDecoderCap.maxHeight, cap.maxHeight),
        maxFps: Math.min(maxDecoderCap.maxFps, cap.maxFps),
      };
    }
    matchedRules.push(ruleId("set_max_decoder_cap", rule, index));
  }

  // 3. force_software_decoder — driver-year fuse + unstable driver families.
  for (const [index, rule] of (policy.force_software_decoder ?? []).entries()) {
    if (!ruleMatchesScope(rule, profile)) continue;
    const yearHit =
      !!rule.driver_date_year_upper?.length &&
      profile.driverYear !== undefined &&
      rule.driver_date_year_upper.some((upper) => profile.driverYear! <= Number(upper));
    const familyHit = matchesAnyRegex(rule.driver_families, profile.driverFamily);
    if (yearHit || familyHit) {
      forceSoftwareDecoder = true;
      matchedRules.push(ruleId("force_software_decoder", rule, index));
    }
  }

  // 4. prefer_tile_diff — YoYoRemote surpass rule.
  for (const [index, rule] of (policy.prefer_tile_diff ?? []).entries()) {
    if (!ruleMatchesScope(rule, profile)) continue;
    const weakCpu = rule.max_cpu_cores !== undefined && profile.cpuCores !== undefined &&
      profile.cpuCores <= rule.max_cpu_cores;
    const headlessHit = rule.headless === true && profile.headless === true;
    const noHwHit = rule.require_hw_h264 === false && profile.hasHwH264 === false;
    if (weakCpu || headlessHit || noHwHit) {
      preferTile = true;
      matchedRules.push(ruleId("prefer_tile_diff", rule, index));
    }
  }

  const preferredCodec: CodecDecision["preferredCodec"] = preferTile ? "tile" : "h264";

  return {
    preferredCodec,
    disableH265,
    forceSoftwareDecoder,
    maxDecoderCap,
    matchedRules,
  };
}
// ---------------------------------------------------------------------------
// Graded disconnect reason taxonomy (Iteration 4 P1.5, "断言语义分级")
// ---------------------------------------------------------------------------

/** Canonical graded disconnect reasons carried by `room.ended`. */
export type DisconnectReason =
  | "peer_disconnected"
  | "kicked"
  | "network_lost"
  | "all_disconnected"
  | "power_action"
  | "session_replaced"
  | "ended_by_controller"
  | "disconnect_lock";

/** Ordered canonical list — exhaustive for UI switches. */
export const DISCONNECT_REASONS: readonly DisconnectReason[] = [
  "peer_disconnected",
  "kicked",
  "network_lost",
  "all_disconnected",
  "power_action",
  "session_replaced",
  "ended_by_controller",
  "disconnect_lock",
] as const;

/** zh/en copy + severity grade per canonical reason (UU-style copy family). */
export const DISCONNECT_COPY: Record<
  DisconnectReason,
  { zh: string; en: string; severity: "info" | "warn" | "error" }
> = {
  peer_disconnected: {
    zh: "对方已断开连接",
    en: "The other side disconnected",
    severity: "info",
  },
  kicked: {
    zh: "你已被移出会话",
    en: "You were kicked from the session",
    severity: "warn",
  },
  network_lost: {
    zh: "网络连接丢失，正在尝试重连",
    en: "Network lost — attempting to reconnect",
    severity: "warn",
  },
  all_disconnected: {
    zh: "所有连接已断开",
    en: "All connections have been closed",
    severity: "error",
  },
  power_action: {
    zh: "对端设备执行了电源操作，连接已结束",
    en: "The remote device performed a power action; the session ended",
    severity: "info",
  },
  session_replaced: {
    zh: "会话已被新的连接取代",
    en: "This session was replaced by a new one",
    severity: "info",
  },
  ended_by_controller: {
    zh: "控制端结束了本次会话",
    en: "The session was ended by the controlling side",
    severity: "info",
  },
  disconnect_lock: {
    zh: "连接已锁定，会话结束",
    en: "Connection locked; the session ended",
    severity: "warn",
  },
};

/** Map raw `room.ended.reason` strings (server/agent dialects) to canonical. */
export function classifyDisconnectReason(raw?: string): DisconnectReason {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return "peer_disconnected";

  // Already canonical?
  if ((DISCONNECT_REASONS as readonly string[]).includes(value)) {
    return value as DisconnectReason;
  }

  if (value.includes("kick") || value.includes("ban")) return "kicked";
  if (
    value.startsWith("power:") ||
    value.includes("power") ||
    value === "shutdown" ||
    value === "reboot" ||
    value === "sleep" ||
    value === "hibernate"
  ) {
    return "power_action";
  }
  if (
    value.includes("replaced") ||
    value.includes("takeover") ||
    value.includes("new room") ||
    value.includes("new_room")
  ) {
    return "session_replaced";
  }
  if (value.includes("lock")) return "disconnect_lock";
  if ((value.includes("end") || value.includes("close")) && value.includes("controller")) {
    return "ended_by_controller";
  }
  if (value === "end" || value === "ended" || value === "closed") {
    return "ended_by_controller";
  }
  if (value.includes("all")) return "all_disconnected";
  if (
    value.includes("timeout") ||
    value.includes("network") ||
    value === "net" ||
    value.includes("lost") ||
    value.includes("unreachable")
  ) {
    return "network_lost";
  }
  // "agent disconnected", "peer disconnected", anything else -> peer_disconnected.
  return "peer_disconnected";
}
