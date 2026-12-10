/**
 * YoYoRemote v9 — TCC / UAC / uinput permission preflight inspector.
 *
 * Clean-room implementation of the permission-preflight spec in
 * `.re/evidence/v9/05-os-driver-abstraction.md` (§3.4 / §4.3), adapted to the
 * v9 wire protocol: {@link inspectOsPermissions} returns a
 * `host.permissions.report` message (`HostPermissionsReportMsg`) and
 * self-verifies it with `isHostPermissionsReportMsg` before returning.
 *
 * Per-platform probes (all read-only; every probe is injectable so the whole
 * matrix is unit-testable on any host OS):
 *
 *  - Linux:   `/dev/uinput` existence + write access, `XDG_SESSION_TYPE`
 *             (Wayland vs X11), PipeWire/PulseAudio socket availability,
 *             with `usermod -aG input` / udev-rule remediation.
 *  - macOS:   Screen Recording / Accessibility / Microphone TCC readiness
 *             (reported by the bundled ScreenCaptureKit helper's preflight
 *             APIs — injected via `opts.probes` or `opts.run`; Node alone
 *             cannot query TCC, so the honest default is `unknown`), with
 *             `open x-apple.systempreferences:…` remediation hints.
 *  - Windows: Administrator/UAC elevation (High Mandatory Level SID),
 *             Windows Firewall rule (`netsh advfirewall`), and Session-0
 *             service readiness (`sc.exe query YoYoRemoteAgent`).
 *
 * Probes never trigger a TCC prompt and never elevate: requesting access is
 * an explicit user action in Settings, surfaced via `remediation`.
 *
 * Zero external dependencies.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  isHostPermissionsReportMsg,
  type HostPermissionsReportMsg,
  type V9PermissionStatus,
} from "../../protocol/src/v9-types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type OsPermissionsPlatform = "linux" | "macos" | "windows";
export type OsSessionKind = "x11" | "wayland" | "console" | "unknown";
export type OsPermissionCheckState = "granted" | "denied" | "unknown" | "not_applicable";

export interface OsPermissionCheck {
  id: string;
  state: OsPermissionCheckState;
  detail: string;
  remedy?: string;
}

export interface OsPermissionsDetailed {
  report: HostPermissionsReportMsg;
  platform: OsPermissionsPlatform;
  sessionKind: OsSessionKind;
  checks: OsPermissionCheck[];
  captureReady: boolean;
  inputReady: boolean;
  audioReady: boolean;
}

export interface OsProbeResult {
  ok: boolean;
  stdout?: string;
  stderr?: string;
}

/** Injectable read-only command probe (argv-array form, never a shell string). */
export type OsProbeRunner = (cmd: string, args: string[]) => OsProbeResult;

/**
 * Explicit probe overrides. Every field is optional; an unset field falls
 * back to the real probe (filesystem / env / command runner). Tests inject
 * these to exercise all three platforms deterministically on one host.
 */
export interface OsPermissionProbes {
  // Linux
  uinputExists?: boolean;
  uinputWritable?: boolean;
  pipewireSocket?: boolean;
  pulseSocket?: boolean;
  xdotoolPresent?: boolean;
  // macOS TCC (from the bundled helper's preflight APIs) / generic overrides
  screenRecording?: V9PermissionStatus;
  accessibility?: V9PermissionStatus;
  microphone?: V9PermissionStatus;
  // Windows
  windowsElevated?: boolean;
  windowsFirewallRule?: boolean;
  windowsSession0Ready?: boolean;
}

export interface InspectOsPermissionsOptions {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  deviceId?: string;
  probes?: OsPermissionProbes;
  /** Injectable command runner. Default: `spawnSync` with a short timeout. */
  run?: OsProbeRunner;
  /** Injectable filesystem probes (default: `node:fs`). */
  fsExists?: (p: string) => boolean;
  fsCanWrite?: (p: string) => boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const UINPUT_DEVICE_PATH = "/dev/uinput";
export const WINDOWS_SERVICE_NAME = "YoYoRemoteAgent";
export const WINDOWS_FIREWALL_RULE_NAME = "YoYoRemote";
export const WINDOWS_HIGH_MANDATORY_SID = "S-1-16-12288";

export const MACOS_REMEDIATION = {
  screenRecording:
    "Grant Screen Recording: open x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture and enable YoYoRemote under Screen & System Audio Recording",
  accessibility:
    "Grant Accessibility: open x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility and enable the YoYoRemote input helper",
  microphone:
    "Grant Microphone: open x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone and enable YoYoRemote",
} as const;

export const LINUX_UINPUT_REMEDIATIONS = [
  "sudo usermod -aG input $USER  # then log out and back in",
  "echo 'KERNEL==\"uinput\", GROUP=\"input\", MODE=\"0660\", TAG+=\"uaccess\"' | sudo tee /etc/udev/rules.d/99-yoyoremote-uinput.rules && sudo udevadm control --reload-rules  # alternative: persistent udev rule for /dev/uinput",
] as const;

const DEFAULT_DEVICE_ID = "yoyoremote-host";

// ---------------------------------------------------------------------------
// Default probes
// ---------------------------------------------------------------------------

export const defaultOsProbeRunner: OsProbeRunner = (cmd, args) => {
  try {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: 1500,
      shell: false,
      windowsHide: true,
    });
    if (r.error) return { ok: false, stderr: String(r.error.message ?? r.error) };
    return { ok: r.status === 0, stdout: r.stdout ?? undefined, stderr: r.stderr ?? undefined };
  } catch (e) {
    return { ok: false, stderr: e instanceof Error ? e.message : String(e) };
  }
};

function defaultFsExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function defaultFsCanWrite(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function normalizeOsPermissionsPlatform(
  platform: string | undefined,
): OsPermissionsPlatform {
  const p = (platform ?? process.platform).trim().toLowerCase();
  if (p === "linux") return "linux";
  if (p === "darwin" || p === "macos") return "macos";
  if (p === "win32" || p === "windows") return "windows";
  throw new Error(`unsupported platform for permission preflight: ${platform ?? process.platform}`);
}

// ---------------------------------------------------------------------------
// Linux helpers (pure)
// ---------------------------------------------------------------------------

export function resolveLinuxSessionKind(env: NodeJS.ProcessEnv): OsSessionKind {
  const type = (env.XDG_SESSION_TYPE ?? "").trim().toLowerCase();
  if (type === "wayland") return "wayland";
  if (type === "x11" || type === "xorg") return "x11";
  if (env.WAYLAND_DISPLAY && env.WAYLAND_DISPLAY.length > 0) return "wayland";
  if (env.DISPLAY && env.DISPLAY.length > 0) return "x11";
  return "unknown";
}

export function linuxPipewireSocketPresent(
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean,
): boolean {
  const runtime = env.PIPEWIRE_RUNTIME_DIR || env.XDG_RUNTIME_DIR || "";
  if (!runtime) return false;
  return exists(path.join(runtime, "pipewire-0"));
}

export function linuxPulseSocketPresent(
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean,
): boolean {
  if (env.PULSE_SERVER && env.PULSE_SERVER.length > 0) return true;
  const runtime = env.XDG_RUNTIME_DIR || "";
  if (!runtime) return false;
  return exists(path.join(runtime, "pulse", "native"));
}

// ---------------------------------------------------------------------------
// Core inspection
// ---------------------------------------------------------------------------

function toCheckState(s: V9PermissionStatus): OsPermissionCheckState {
  return s === "not_required" ? "not_applicable" : s;
}

function buildReport(
  deviceId: string,
  platform: OsPermissionsPlatform,
  screenRecording: V9PermissionStatus,
  accessibility: V9PermissionStatus,
  microphone: V9PermissionStatus,
  inputDevice: V9PermissionStatus,
  remediation: string[],
): HostPermissionsReportMsg {
  const report: HostPermissionsReportMsg = {
    v: 1,
    type: "host.permissions.report",
    deviceId: deviceId.length > 0 ? deviceId : DEFAULT_DEVICE_ID,
    platform,
    screenRecording,
    accessibility,
    microphone,
    inputDevice,
    ...(remediation.length > 0 ? { remediation: remediation.slice(0, 64) } : {}),
  };
  if (!isHostPermissionsReportMsg(report)) {
    throw new Error(`internal error: generated report failed protocol validation: ${JSON.stringify(report)}`);
  }
  return report;
}

function inspectLinux(opts: InspectOsPermissionsOptions): OsPermissionsDetailed {
  const env = opts.env ?? process.env;
  const probes = opts.probes ?? {};
  const exists = opts.fsExists ?? defaultFsExists;
  const canWrite = opts.fsCanWrite ?? defaultFsCanWrite;
  const run = opts.run ?? defaultOsProbeRunner;
  const deviceId = opts.deviceId ?? env.YOYO_DEVICE_ID ?? DEFAULT_DEVICE_ID;

  const sessionKind = resolveLinuxSessionKind(env);
  const uinputExists = probes.uinputExists ?? exists(UINPUT_DEVICE_PATH);
  const uinputWritable = probes.uinputWritable ?? (uinputExists ? canWrite(UINPUT_DEVICE_PATH) : false);
  const pipewireSocket = probes.pipewireSocket ?? linuxPipewireSocketPresent(env, exists);
  const pulseSocket = probes.pulseSocket ?? linuxPulseSocketPresent(env, exists);

  let xdotoolPresent = probes.xdotoolPresent;
  if (xdotoolPresent === undefined && sessionKind === "x11" && !uinputWritable) {
    try {
      xdotoolPresent = run("which", ["xdotool"]).ok;
    } catch {
      xdotoolPresent = false;
    }
  }
  xdotoolPresent = xdotoolPresent ?? false;

  const checks: OsPermissionCheck[] = [];
  const remediation: string[] = [];

  // Session
  if (sessionKind === "wayland" || sessionKind === "x11") {
    checks.push({
      id: "linux.session",
      state: "granted",
      detail:
        sessionKind === "wayland"
          ? "Wayland session detected (XDG_SESSION_TYPE/WAYLAND_DISPLAY); capture must use the PipeWire portal, input uses /dev/uinput"
          : "X11 session detected (XDG_SESSION_TYPE/DISPLAY); capture via x11grab, input via xdotool or /dev/uinput",
    });
  } else {
    checks.push({
      id: "linux.session",
      state: "denied",
      detail: "No graphical session detected (no WAYLAND_DISPLAY/DISPLAY, XDG_SESSION_TYPE unset)",
      remedy: "Start the agent inside the graphical session (not SSH/service without DISPLAY/WAYLAND_DISPLAY).",
    });
    remediation.push("Start the agent inside the graphical session (not SSH/service without DISPLAY/WAYLAND_DISPLAY).");
  }

  // Screen recording
  let screenRecording: V9PermissionStatus;
  if (probes.screenRecording) {
    screenRecording = probes.screenRecording;
  } else if (sessionKind === "x11") {
    screenRecording = "granted";
  } else if (sessionKind === "wayland") {
    screenRecording = pipewireSocket ? "granted" : "denied";
  } else {
    screenRecording = "denied";
  }
  checks.push({
    id: "linux.capture",
    state: toCheckState(screenRecording),
    detail:
      sessionKind === "wayland"
        ? pipewireSocket
          ? "PipeWire socket present; Wayland screencast via xdg-desktop-portal is available"
          : "Wayland session without a PipeWire socket; screencast portal unavailable"
        : sessionKind === "x11"
          ? "X11 session; screen capture does not require a TCC-style grant"
          : "No graphical session; screen capture unavailable",
    ...(screenRecording === "denied"
      ? {
          remedy:
            "Start PipeWire + the xdg-desktop-portal for Wayland capture: systemctl --user start pipewire pipewire-pulse wireplumber  (or log in on X11)",
        }
      : {}),
  });
  if (screenRecording === "denied") {
    remediation.push(
      "Start PipeWire + the xdg-desktop-portal for Wayland capture: systemctl --user start pipewire pipewire-pulse wireplumber  (or log in on X11)",
    );
  }

  // Accessibility: no TCC equivalent on Linux.
  checks.push({
    id: "linux.accessibility",
    state: "not_applicable",
    detail: "Linux has no TCC-style Accessibility grant; input needs /dev/uinput write (Wayland) or X auth (X11)",
  });

  // Microphone / audio server
  const audioReady = pipewireSocket || pulseSocket;
  const microphone: V9PermissionStatus = probes.microphone ?? (audioReady ? "granted" : "denied");
  checks.push({
    id: "linux.audio",
    state: toCheckState(microphone),
    detail: audioReady
      ? `Audio server socket present (${pipewireSocket ? "PipeWire" : "PulseAudio"}); microphone capture available`
      : "No PipeWire/PulseAudio socket found (XDG_RUNTIME_DIR/pipewire-0, pulse/native); microphone capture unavailable",
    ...(microphone === "denied"
      ? {
          remedy:
            "Start the audio server: systemctl --user start pipewire pipewire-pulse wireplumber  (or install pulseaudio-utils and run pulseaudio --start)",
        }
      : {}),
  });
  if (microphone === "denied") {
    remediation.push(
      "Start the audio server: systemctl --user start pipewire pipewire-pulse wireplumber  (or install pulseaudio-utils and run pulseaudio --start)",
    );
  }

  // Input device (/dev/uinput, with xdotool fallback on X11)
  let inputDevice: V9PermissionStatus;
  if (uinputWritable) {
    inputDevice = "granted";
  } else if (sessionKind === "x11" && xdotoolPresent) {
    inputDevice = "granted";
  } else {
    inputDevice = "denied";
  }
  const inputDetail = uinputWritable
    ? "/dev/uinput is writable; virtual input device injection available"
    : sessionKind === "x11" && xdotoolPresent
      ? "/dev/uinput not writable, but xdotool is present on X11; input injection via XTest available"
      : !uinputExists
        ? "/dev/uinput does not exist (kernel module uinput not loaded, or container without device access)"
        : "/dev/uinput exists but is not writable by this user (missing `input` group membership)";
  checks.push({
    id: "linux.input.uinput",
    state: toCheckState(inputDevice),
    detail: inputDetail,
    ...(inputDevice === "denied" ? { remedy: LINUX_UINPUT_REMEDIATIONS.join(" ; ") } : {}),
  });
  if (inputDevice === "denied") {
    for (const r of LINUX_UINPUT_REMEDIATIONS) remediation.push(r);
    if (sessionKind === "x11") {
      remediation.push("Or install xdotool for X11 input injection: sudo apt install xdotool");
    }
  }

  const report = buildReport(
    deviceId,
    "linux",
    screenRecording,
    "not_required",
    microphone,
    inputDevice,
    [...new Set(remediation)],
  );
  return {
    report,
    platform: "linux",
    sessionKind,
    checks,
    captureReady: screenRecording === "granted",
    inputReady: inputDevice === "granted",
    audioReady: microphone === "granted",
  };
}

function inspectMacos(opts: InspectOsPermissionsOptions): OsPermissionsDetailed {
  const env = opts.env ?? process.env;
  const probes = opts.probes ?? {};
  const deviceId = opts.deviceId ?? env.YOYO_DEVICE_ID ?? DEFAULT_DEVICE_ID;

  // Node alone cannot query TCC; the bundled helper's preflight APIs report
  // these. Without an injected probe the honest state is `unknown` (never
  // trigger a prompt from preflight).
  const screenRecording: V9PermissionStatus = probes.screenRecording ?? "unknown";
  const accessibility: V9PermissionStatus = probes.accessibility ?? "unknown";
  const microphone: V9PermissionStatus = probes.microphone ?? "unknown";
  const inputDevice: V9PermissionStatus =
    accessibility === "not_required" ? "not_required" : accessibility;

  const checks: OsPermissionCheck[] = [
    {
      id: "macos.session",
      state: "granted",
      detail: "macOS console session assumed; capture/input helpers must run as the console user (loginwindow sessions cannot be captured)",
    },
    {
      id: "macos.tcc.screen-recording",
      state: toCheckState(screenRecording),
      detail:
        screenRecording === "granted"
          ? "Screen Recording TCC granted (helper preflight)"
          : "Screen Recording TCC not confirmed granted (helper preflight unavailable or denied)",
      ...(screenRecording !== "granted" ? { remedy: MACOS_REMEDIATION.screenRecording } : {}),
    },
    {
      id: "macos.tcc.accessibility",
      state: toCheckState(accessibility),
      detail:
        accessibility === "granted"
          ? "Accessibility TCC granted (AXIsProcessTrusted); CGEventPost input injection available"
          : "Accessibility TCC not confirmed granted; CGEvent input injection will be dropped by the OS",
      ...(accessibility !== "granted" && accessibility !== "not_required"
        ? { remedy: MACOS_REMEDIATION.accessibility }
        : {}),
    },
    {
      id: "macos.tcc.microphone",
      state: toCheckState(microphone),
      detail:
        microphone === "granted"
          ? "Microphone TCC authorized"
          : "Microphone TCC not confirmed authorized; mic capture will be silent/denied",
      ...(microphone !== "granted" && microphone !== "not_required"
        ? { remedy: MACOS_REMEDIATION.microphone }
        : {}),
    },
    {
      id: "macos.tcc.input-monitoring",
      state: "unknown",
      detail:
        "Input Monitoring is only needed for global key listeners (not for CGEventPost); probe via the input helper when listeners are enabled",
    },
  ];

  const remediation: string[] = [];
  if (screenRecording === "denied" || screenRecording === "unknown") remediation.push(MACOS_REMEDIATION.screenRecording);
  if (accessibility === "denied" || accessibility === "unknown") remediation.push(MACOS_REMEDIATION.accessibility);
  if (microphone === "denied" || microphone === "unknown") remediation.push(MACOS_REMEDIATION.microphone);

  const report = buildReport(deviceId, "macos", screenRecording, accessibility, microphone, inputDevice, remediation);
  return {
    report,
    platform: "macos",
    sessionKind: "console",
    checks,
    captureReady: screenRecording === "granted",
    inputReady: inputDevice === "granted",
    audioReady: microphone === "granted",
  };
}

function inspectWindows(opts: InspectOsPermissionsOptions): OsPermissionsDetailed {
  const env = opts.env ?? process.env;
  const probes = opts.probes ?? {};
  const run = opts.run ?? defaultOsProbeRunner;
  const deviceId = opts.deviceId ?? env.YOYO_DEVICE_ID ?? DEFAULT_DEVICE_ID;

  // Elevation: whoami /groups contains the High Mandatory Level SID.
  let elevated = probes.windowsElevated;
  if (elevated === undefined) {
    try {
      const r = run("whoami", ["/groups"]);
      if (r.ok && r.stdout) elevated = r.stdout.includes(WINDOWS_HIGH_MANDATORY_SID);
    } catch {
      elevated = undefined;
    }
  }

  // Firewall rule.
  let firewallRule = probes.windowsFirewallRule;
  if (firewallRule === undefined) {
    try {
      const r = run("netsh", [
        "advfirewall",
        "firewall",
        "show",
        "rule",
        `name=${WINDOWS_FIREWALL_RULE_NAME}`,
      ]);
      if (r.ok && r.stdout !== undefined) firewallRule = /enabled:\s*yes/i.test(r.stdout) || r.stdout.length > 0;
    } catch {
      firewallRule = undefined;
    }
  }

  // Session-0 service readiness.
  let session0Ready = probes.windowsSession0Ready;
  if (session0Ready === undefined) {
    try {
      const r = run("sc.exe", ["query", WINDOWS_SERVICE_NAME]);
      if (r.ok) session0Ready = true;
      else if (r.stdout !== undefined || r.stderr !== undefined) session0Ready = false;
    } catch {
      session0Ready = undefined;
    }
  }

  const screenRecording: V9PermissionStatus =
    probes.screenRecording ?? (elevated !== undefined || session0Ready !== undefined ? "granted" : "unknown");
  const accessibility: V9PermissionStatus = probes.accessibility ?? "not_required";
  const microphone: V9PermissionStatus = probes.microphone ?? "unknown";
  const inputDevice: V9PermissionStatus =
    elevated === undefined ? "unknown" : "granted";

  const checks: OsPermissionCheck[] = [
    {
      id: "windows.session",
      state: "granted",
      detail: "Interactive console session assumed; the UAC secure desktop is never automatable",
    },
    {
      id: "windows.elevation",
      state: elevated === true ? "granted" : "unknown",
      detail:
        elevated === true
          ? "Process is elevated (High Mandatory Level); SendInput can target elevated windows"
          : elevated === false
            ? "Process is not elevated (UAC); SendInput works for non-elevated windows but elevated targets are blocked by UIPI"
            : "Elevation state unknown (whoami /groups probe unavailable)",
      ...(elevated === false
        ? {
            remedy:
              "Input into elevated windows needs an elevated YoYo helper/service (UIPI); capture, lock and mute work unelevated",
          }
        : {}),
    },
    {
      id: "windows.firewall",
      state: firewallRule === true ? "granted" : firewallRule === false ? "denied" : "unknown",
      detail:
        firewallRule === true
          ? `Windows Firewall inbound rule "${WINDOWS_FIREWALL_RULE_NAME}" present and enabled`
          : firewallRule === false
            ? `Windows Firewall inbound rule "${WINDOWS_FIREWALL_RULE_NAME}" not found; first inbound connection may prompt/block`
            : "Windows Firewall rule state unknown (netsh probe unavailable)",
      ...(firewallRule === false
        ? {
            remedy: `netsh advfirewall firewall add rule name="${WINDOWS_FIREWALL_RULE_NAME}" dir=in action=allow program="C:\\Program Files\\YoYoRemote\\yoyo-tray.exe" enable=yes`,
          }
        : {}),
    },
    {
      id: "windows.session0-service",
      state: session0Ready === true ? "granted" : session0Ready === false ? "denied" : "unknown",
      detail:
        session0Ready === true
          ? `Session-0 service ${WINDOWS_SERVICE_NAME} is installed (sc.exe query succeeded); unattended/locked hosting available`
          : session0Ready === false
            ? `Session-0 service ${WINDOWS_SERVICE_NAME} not installed; agent only runs in the interactive session`
            : "Session-0 service readiness unknown (sc.exe probe unavailable)",
      ...(session0Ready === false
        ? {
            remedy: `sc.exe create ${WINDOWS_SERVICE_NAME} binPath= "C:\\Program Files\\YoYoRemote\\yoyo-service.exe" start= auto  (run elevated, from the YoYoRemote installer)`,
          }
        : {}),
    },
    {
      id: "windows.audio.wasapi",
      state: toCheckState(microphone),
      detail:
        microphone === "granted"
          ? "Microphone/WASAPI capture path ready"
          : "WASAPI loopback helper not probed in v9.0; system-audio capture unavailable until the helper ships (control/mute unaffected)",
    },
  ];

  const remediation: string[] = [];
  if (elevated === false) {
    remediation.push(
      "Input into elevated windows needs an elevated YoYo helper/service (UIPI); capture, lock and mute work unelevated",
    );
  }
  if (firewallRule === false) {
    remediation.push(
      `netsh advfirewall firewall add rule name="${WINDOWS_FIREWALL_RULE_NAME}" dir=in action=allow program="C:\\Program Files\\YoYoRemote\\yoyo-tray.exe" enable=yes`,
    );
  }
  if (session0Ready === false) {
    remediation.push(
      `sc.exe create ${WINDOWS_SERVICE_NAME} binPath= "C:\\Program Files\\YoYoRemote\\yoyo-service.exe" start= auto  (run elevated, from the YoYoRemote installer)`,
    );
  }
  if (microphone === "unknown" || microphone === "denied") {
    remediation.push(
      "WASAPI helper missing; system-audio capture unavailable (mic path unaffected) — install the YoYoRemote audio helper",
    );
  }

  const report = buildReport(
    deviceId,
    "windows",
    screenRecording,
    accessibility,
    microphone,
    inputDevice,
    [...new Set(remediation)],
  );
  return {
    report,
    platform: "windows",
    sessionKind: "console",
    checks,
    captureReady: screenRecording === "granted",
    inputReady: inputDevice === "granted",
    audioReady: microphone === "granted",
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function inspectOsPermissionsDetailed(
  opts: InspectOsPermissionsOptions = {},
): OsPermissionsDetailed {
  const platform = normalizeOsPermissionsPlatform(opts.platform);
  if (platform === "linux") return inspectLinux(opts);
  if (platform === "macos") return inspectMacos(opts);
  return inspectWindows(opts);
}

/**
 * Inspect OS permissions and return a protocol-valid
 * `host.permissions.report` (`isHostPermissionsReportMsg`-verified).
 */
export function inspectOsPermissions(
  opts: InspectOsPermissionsOptions = {},
): HostPermissionsReportMsg {
  return inspectOsPermissionsDetailed(opts).report;
}

/** Alias matching the §3.4 spec name in `.re/evidence/v9/05-os-driver-abstraction.md`. */
export const preflightOsPermissions = inspectOsPermissions;
export const preflightOsPermissionsDetailed = inspectOsPermissionsDetailed;
