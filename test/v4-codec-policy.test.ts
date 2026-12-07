/**
 * v4 codec-policy + graded disconnect taxonomy tests.
 *
 * Run via npm test (glob pattern) under Node 22+ type-stripping.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  loadDefaultCodecPolicy,
  evaluateCodecPolicy,
  DISCONNECT_COPY,
  classifyDisconnectReason,
  DISCONNECT_REASONS,
  type CodecPolicyConfig,
  type HardwareProfile,
} from "../packages/protocol/src/codec-policy.ts";

// ---------------------------------------------------------------------------
// Default policy loading & schema validation
// ---------------------------------------------------------------------------

test("loadDefaultCodecPolicy loads codec-policy.json and validates schema", () => {
  const policy = loadDefaultCodecPolicy();
  assert.equal(policy.version, 1);
  assert.ok(Array.isArray(policy.disable_h265_codec));
  assert.ok(Array.isArray(policy.set_max_decoder_cap));
  assert.ok(Array.isArray(policy.force_software_decoder));
  assert.ok(Array.isArray(policy.prefer_tile_diff));
  assert.ok(policy.disable_h265_codec!.length > 0);
  assert.ok(policy.set_max_decoder_cap!.length > 0);
  assert.ok(policy.force_software_decoder!.length > 0);
  assert.ok(policy.prefer_tile_diff!.length > 0);
  for (const rule of policy.disable_h265_codec!) {
    assert.equal(rule.enable, true);
    assert.ok(Array.isArray(rule.graphic_cards));
  }
  for (const rule of policy.set_max_decoder_cap!) {
    assert.equal(typeof rule.max_width, "number");
    assert.equal(typeof rule.max_height, "number");
    assert.equal(typeof rule.max_fps, "number");
  }
});

// ---------------------------------------------------------------------------
// Legacy GPU regex blacklist
// ---------------------------------------------------------------------------

test("legacy GPUs (GTX 750 Ti, GTX 980, QUADRO P2000) disable H265", () => {
  const policy = loadDefaultCodecPolicy();
  for (const gpu of [
    "NVIDIA GeForce GTX 750 Ti",
    "NVIDIA GeForce GTX 980",
    "NVIDIA QUADRO P2000",
    "Intel(R) HD Graphics 4600",
  ]) {
    const r = evaluateCodecPolicy(
      { role: "controller", platform: "windows", gpuName: gpu },
      policy,
    );
    assert.equal(r.disableH265, true, `expected H265 disabled for ${gpu}`);
    assert.ok(r.matchedRules.includes("legacy-gpu-hevc-blacklist"), `matched for ${gpu}`);
  }
});

test("modern GPU (RTX 4090, 2025 driver, HW H264) stays on hardware H264", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    {
      role: "controller",
      platform: "windows",
      gpuName: "NVIDIA GeForce RTX 4090",
      driverYear: 2025,
      hasHwH264: true,
    },
    policy,
  );
  assert.equal(r.disableH265, false);
  assert.equal(r.forceSoftwareDecoder, false);
  assert.equal(r.preferredCodec, "h264");
  assert.equal(r.maxDecoderCap, null);
  assert.deepEqual(r.matchedRules, []);
});

test("GPU blacklist only applies to controller role", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    { role: "controlled", platform: "windows", gpuName: "NVIDIA GeForce GTX 980" },
    policy,
  );
  assert.equal(r.disableH265, false);
});

// ---------------------------------------------------------------------------
// Android decoder cap
// ---------------------------------------------------------------------------

test("Lenovo TB371FC decoder is capped to 1080p60", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "android", brand: "Lenovo", model: "TB371FC" },
    policy,
  );
  assert.ok(r.maxDecoderCap !== null);
  assert.equal(r.maxDecoderCap!.maxFps, 60);
  assert.equal(r.maxDecoderCap!.maxWidth, 1920);
  assert.equal(r.maxDecoderCap!.maxHeight, 1080);
  assert.ok(r.matchedRules.includes("lenovo-tb371fc-cap"));
});

test("unrelated Android device gets no decoder cap", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "android", brand: "Google", model: "Pixel 8" },
    policy,
  );
  assert.equal(r.maxDecoderCap, null);
});

// ---------------------------------------------------------------------------
// Windows driver-year cutoff
// ---------------------------------------------------------------------------

test("old Windows driver (<= 2024) forces software decoder", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "windows", driverYear: 2023 },
    policy,
  );
  assert.equal(r.forceSoftwareDecoder, true);
  assert.ok(r.matchedRules.includes("force-software-decoder"));
});

test("new Windows driver (2025) keeps hardware decoder", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "windows", driverYear: 2025 },
    policy,
  );
  assert.equal(r.forceSoftwareDecoder, false);
});

// ---------------------------------------------------------------------------
// Tile-diff surpass rule
// ---------------------------------------------------------------------------

test("headless host prefers tile codec", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "linux", headless: true, cpuCores: 8, hasHwH264: true },
    policy,
  );
  assert.equal(r.preferredCodec, "tile");
});

test("host without HW H.264 prefers tile codec", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "linux", headless: false, cpuCores: 8, hasHwH264: false },
    policy,
  );
  assert.equal(r.preferredCodec, "tile");
});

test("weak CPU (<= 2 cores) prefers tile codec", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "linux", cpuCores: 2, hasHwH264: true },
    policy,
  );
  assert.equal(r.preferredCodec, "tile");
});

test("healthy host stays on h264", () => {
  const policy = loadDefaultCodecPolicy();
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "linux", cpuCores: 8, hasHwH264: true },
    policy,
  );
  assert.equal(r.preferredCodec, "h264");
});
// ---------------------------------------------------------------------------
// Custom override policy injection
// ---------------------------------------------------------------------------

test("custom override policy injection replaces default rules", () => {
  const custom: CodecPolicyConfig = {
    version: 1,
    disable_h265_codec: [
      {
        id: "kill-intel",
        enable: true,
        graphic_cards: ["Intel.*UHD"],
        platforms: ["windows"],
        roles: ["controller"],
      } as never,
    ],
    force_software_decoder: [],
    set_max_decoder_cap: [],
  };
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "windows", gpuName: "Intel UHD 770" },
    custom,
  );
  assert.equal(r.disableH265, true);
  // Default GPU blacklist is gone in the custom policy:
  const r2 = evaluateCodecPolicy(
    { role: "controller", platform: "windows", gpuName: "NVIDIA GeForce GTX 980" },
    custom,
  );
  assert.equal(r2.disableH265, false);
  // Custom policy has no driver-year fuse at all:
  assert.equal(r.forceSoftwareDecoder, false);
});

test("disabled custom rule (enable: false) is skipped", () => {
  const custom: CodecPolicyConfig = {
    version: 1,
    disable_h265_codec: [
      { enable: false, graphic_cards: ["GTX\\s*[6-9]"], roles: ["controller"], platforms: ["windows"] },
    ],
  };
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "windows", gpuName: "NVIDIA GeForce GTX 980" },
    custom,
  );
  assert.equal(r.disableH265, false);
});

test("empty policy is a no-op", () => {
  const r = evaluateCodecPolicy(
    { role: "controller", platform: "windows", gpuName: "NVIDIA GeForce GTX 980", driverYear: 2020 },
    { version: 1 },
  );
  assert.deepEqual(r, {
    preferredCodec: "h264",
    disableH265: false,
    forceSoftwareDecoder: false,
    maxDecoderCap: null,
    matchedRules: [],
  });
});

test("policy arg defaults to loadDefaultCodecPolicy()", () => {
  const profile: HardwareProfile = {
    role: "controller",
    platform: "android",
    brand: "Lenovo",
    model: "TB371FC",
  };
  const withDefault = evaluateCodecPolicy(profile);
  const explicit = evaluateCodecPolicy(profile, loadDefaultCodecPolicy());
  assert.deepEqual(withDefault, explicit);
});

// ---------------------------------------------------------------------------
// Graded disconnect taxonomy
// ---------------------------------------------------------------------------

const RAW_CASES: Array<[string | undefined, string]> = [
  ["kicked", "kicked"],
  ["kicked by host", "kicked"],
  ["banned", "kicked"],
  ["network", "network_lost"],
  ["network lost", "network_lost"],
  ["timeout", "network_lost"],
  ["net", "network_lost"],
  ["unreachable", "network_lost"],
  ["all_disconnected", "all_disconnected"],
  ["all peers disconnected", "all_disconnected"],
  ["power:shutdown", "power_action"],
  ["power:sleep", "power_action"],
  ["shutdown", "power_action"],
  ["reboot", "power_action"],
  ["replaced by new room", "session_replaced"],
  ["session replaced", "session_replaced"],
  ["new_room", "session_replaced"],
  ["ended by controller", "ended_by_controller"],
  ["ended", "ended_by_controller"],
  ["closed_by_controller", "ended_by_controller"],
  ["disconnect_lock", "disconnect_lock"],
  ["locked", "disconnect_lock"],
  ["agent disconnected", "peer_disconnected"],
  ["peer_disconnected", "peer_disconnected"],
  [undefined, "peer_disconnected"],
  ["", "peer_disconnected"],
];

for (const [raw, expected] of RAW_CASES) {
  test(`classifyDisconnectReason(${JSON.stringify(raw)}) -> ${expected}`, () => {
    assert.equal(classifyDisconnectReason(raw), expected);
  });
}

test("DISCONNECT_REASONS has all 8 canonical reasons in order", () => {
  assert.equal(DISCONNECT_REASONS.length, 8);
  assert.deepEqual([...DISCONNECT_REASONS], [
    "peer_disconnected",
    "kicked",
    "network_lost",
    "all_disconnected",
    "power_action",
    "session_replaced",
    "ended_by_controller",
    "disconnect_lock",
  ]);
});

test("DISCONNECT_COPY covers every canonical reason with zh/en/severity", () => {
  for (const reason of DISCONNECT_REASONS) {
    const copy = DISCONNECT_COPY[reason];
    assert.ok(copy, `${reason} has copy`);
    assert.ok(copy.zh.length > 0 && /[^\x00-\x7F]/.test(copy.zh), `${reason} zh copy`);
    assert.ok(copy.en.length > 0 && !/[^\x00-\x7F\u2014]/.test(copy.en), `${reason} en copy`);
    assert.ok(
      ["info", "warn", "error"].includes(copy.severity),
      `${reason} severity`,
    );
  }
  assert.equal(Object.keys(DISCONNECT_COPY).length, DISCONNECT_REASONS.length);
});

test("every canonical reason round-trips through classifyDisconnectReason", () => {
  for (const reason of DISCONNECT_REASONS) {
    assert.equal(classifyDisconnectReason(reason), reason);
  }
});
