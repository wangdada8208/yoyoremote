/**
 * YoYoRemote — Cross-platform OS `AudioRoutingBackend` adapters.
 *
 * Bridges `AudioRoutingManager` (`v11-audio-dsp-routing.ts`) to real host OS
 * audio controls:
 *   - **Windows**: WASAPI host mute/restore via `NativeWin32Privacy.setHostMute`
 *     (`packages/native-core/win32.ts`).
 *   - **macOS**: CoreAudio host mute/restore via `setMacOsHostMute` and default
 *     output discovery via `probeMacOsCapabilities`
 *     (`packages/native-core/macos.ts`).
 *   - **Linux**: PulseAudio/PipeWire `pactl` (argv-only `execFileSync` with
 *     `shell: false` via `createArgvCommandRunner`) for device discovery,
 *     default sink/source switching, `module-null-sink` privacy routing, and
 *     sink mute/volume control.
 *
 * Safety & honesty:
 *   - Respects `dryRun` (wired to `!isOsExecEnabled()` / `YOYO_OS_EXEC` in the
 *     agent) so tests and headless CI never mutate host audio state.
 *   - In live mode (`dryRun: false`), missing native addons or failed OS calls
 *     throw / return `false` with a real diagnostic message instead of
 *     returning silent success.
 */

import {
  createArgvCommandRunner,
  isOsExecEnabled,
  type CommandRunResult,
  type CommandRunner,
  type CommandSpec,
} from "./platform-os.ts";
import {
  clamp,
  defaultVirtualAudioDevices,
  type AudioBackendRecoveryMetadata,
  type AudioDeviceInfo,
  type AudioEndpointRole,
  type AudioFlow,
  type AudioRoutingBackend,
} from "./v11-audio-dsp-routing.ts";
import { NativeWin32Privacy } from "../../native-core/win32.ts";
import {
  probeMacOsCapabilities,
  setMacOsHostMute,
  type NativeMacOsCapabilities,
  type NativeMacOsMuteResult,
} from "../../native-core/macos.ts";

export type AudioRoutingPlatform = "linux" | "windows" | "macos";

export interface AudioRoutingBackendCapability {
  platform: AudioRoutingPlatform;
  backend: string;
  available: boolean;
  dryRun: boolean;
  lastError: string | null;
}

export interface RecordedAudioCommand {
  command: string;
  args: string[];
  dryRun: boolean;
  description?: string;
}

export interface Win32AudioPrivacyLike {
  setHostMute(muted: boolean): boolean;
}

export interface Win32AudioModuleLike {
  NativeWin32Privacy: new () => Win32AudioPrivacyLike;
}

export interface MacOsAudioModuleLike {
  probeMacOsCapabilities: () => Pick<
    NativeMacOsCapabilities,
    "audioDefaultOutputDeviceId" | "audioDefaultOutputDeviceName"
  > &
    Partial<NativeMacOsCapabilities>;
  setMacOsHostMute: (muted: boolean) => NativeMacOsMuteResult | boolean;
}

export interface PlatformAudioRoutingBackendOptions {
  platform?: AudioRoutingPlatform | NodeJS.Platform;
  /** Default: `!isOsExecEnabled()` so live OS commands require `YOYO_OS_EXEC=1`. */
  dryRun?: boolean;
  /** Override `pactl` binary on Linux (default `"pactl"`). */
  pactlPath?: string;
  /** Injectable argv-only command runner for Linux `pactl` calls. */
  runner?: CommandRunner;
  /** Virtual null-sink name for Linux host-mute privacy routing. */
  nullSinkName?: string;
  /** Injectable Win32 native module loader (tests / mocks). */
  win32Loader?: () => Win32AudioModuleLike;
  /** Injectable macOS native module loader (tests / mocks). */
  macosLoader?: () => MacOsAudioModuleLike;
}

export interface PlatformAudioRoutingBackend extends AudioRoutingBackend {
  readonly platform: AudioRoutingPlatform;
  readonly dryRun: boolean;
  readonly commands: RecordedAudioCommand[];
  getCapabilityStatus(): AudioRoutingBackendCapability;
}

export function detectAudioRoutingPlatform(
  input: AudioRoutingPlatform | NodeJS.Platform = process.platform,
): AudioRoutingPlatform {
  if (input === "windows" || input === "win32") return "windows";
  if (input === "macos" || input === "darwin") return "macos";
  return "linux";
}

function defaultWin32AudioLoader(): Win32AudioModuleLike {
  return { NativeWin32Privacy };
}

function defaultMacOsAudioLoader(): MacOsAudioModuleLike {
  return { probeMacOsCapabilities, setMacOsHostMute };
}

const DEFAULT_ROLES_TRUE: Record<AudioEndpointRole, boolean> = {
  console: true,
  multimedia: true,
  communications: true,
};

const DEFAULT_ROLES_FALSE: Record<AudioEndpointRole, boolean> = {
  console: false,
  multimedia: false,
  communications: false,
};

function makePhysicalRenderDevice(id: string, friendlyName: string): AudioDeviceInfo {
  return {
    id,
    flow: "render",
    friendlyName,
    isVirtual: false,
    supports48k16: true,
    volumeControl: true,
    minVolume: 0,
    maxVolume: 255,
    isDefaultForRole: { ...DEFAULT_ROLES_TRUE },
  };
}

// ===========================================================================
// Windows WASAPI Adapter (`NativeWin32Privacy.setHostMute`)
// ===========================================================================

export class Win32AudioRoutingBackend implements PlatformAudioRoutingBackend {
  readonly platform: AudioRoutingPlatform = "windows";
  readonly dryRun: boolean;
  readonly commands: RecordedAudioCommand[] = [];

  private readonly win32Loader: () => Win32AudioModuleLike;
  private win32Instance: Win32AudioPrivacyLike | null = null;
  private lastError: string | null = null;
  private defaultRenderId = "win32-default-render";
  private defaultCaptureId = "yoyoremote-virtual-microphone";

  constructor(opts: Pick<PlatformAudioRoutingBackendOptions, "dryRun" | "win32Loader"> = {}) {
    this.dryRun = opts.dryRun ?? !isOsExecEnabled();
    this.win32Loader = opts.win32Loader ?? defaultWin32AudioLoader;
  }

  getCapabilityStatus(): AudioRoutingBackendCapability {
    return {
      platform: this.platform,
      backend: "win32-wasapi-privacy",
      available: this.lastError === null,
      dryRun: this.dryRun,
      lastError: this.lastError,
    };
  }

  private ensureWin32(): Win32AudioPrivacyLike {
    if (this.win32Instance) return this.win32Instance;
    try {
      const mod = this.win32Loader();
      this.win32Instance = new mod.NativeWin32Privacy();
      return this.win32Instance;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = `win32 WASAPI unavailable: ${msg}`;
      throw new Error(this.lastError);
    }
  }

  listDevices(): AudioDeviceInfo[] {
    return [
      makePhysicalRenderDevice("win32-default-render", "Windows Default Speakers (WASAPI)"),
      ...defaultVirtualAudioDevices(),
    ];
  }

  getDefaultDeviceId(flow: AudioFlow, _role: AudioEndpointRole): string | null {
    return flow === "render" ? this.defaultRenderId : this.defaultCaptureId;
  }

  setDefaultDeviceId(flow: AudioFlow, role: AudioEndpointRole, deviceId: string): boolean {
    this.commands.push({
      command: "win32.setDefaultDeviceId",
      args: [flow, role, deviceId],
      dryRun: this.dryRun,
    });
    if (flow === "render") this.defaultRenderId = deviceId;
    else this.defaultCaptureId = deviceId;
    return true;
  }

  setChannelVolume(deviceId: string, volume01: number, muted: boolean): boolean {
    this.commands.push({
      command: "win32.setHostMute",
      args: [deviceId, String(clamp(volume01, 0, 1)), String(muted)],
      dryRun: this.dryRun,
    });
    if (this.dryRun) return true;
    const privacy = this.ensureWin32();
    let ok = false;
    try {
      ok = Boolean(privacy.setHostMute(Boolean(muted)));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = `win32 setHostMute(${muted}) failed: ${msg}`;
      throw new Error(this.lastError);
    }
    if (!ok) {
      this.lastError = `win32 setHostMute(${muted}) returned false`;
      throw new Error(this.lastError);
    }
    this.lastError = null;
    return true;
  }
}

// ===========================================================================
// macOS CoreAudio Adapter (`probeMacOsCapabilities` + `setMacOsHostMute`)
// ===========================================================================

export class MacOsAudioRoutingBackend implements PlatformAudioRoutingBackend {
  readonly platform: AudioRoutingPlatform = "macos";
  readonly dryRun: boolean;
  readonly commands: RecordedAudioCommand[] = [];

  private readonly macosLoader: () => MacOsAudioModuleLike;
  private lastError: string | null = null;
  private discoveredRenderId = "macos-default-render";
  private discoveredRenderName = "macOS Default Output (CoreAudio)";
  private defaultRenderId: string | null = null;
  private defaultCaptureId = "yoyoremote-virtual-microphone";

  constructor(opts: Pick<PlatformAudioRoutingBackendOptions, "dryRun" | "macosLoader"> = {}) {
    this.dryRun = opts.dryRun ?? !isOsExecEnabled();
    this.macosLoader = opts.macosLoader ?? defaultMacOsAudioLoader;
  }

  getCapabilityStatus(): AudioRoutingBackendCapability {
    return {
      platform: this.platform,
      backend: "macos-coreaudio",
      available: this.lastError === null,
      dryRun: this.dryRun,
      lastError: this.lastError,
    };
  }

  private refreshDiscoveredDevice(): void {
    try {
      const mod = this.macosLoader();
      const caps = mod.probeMacOsCapabilities();
      if (caps && (caps.audioDefaultOutputDeviceId > 0 || caps.audioDefaultOutputDeviceName)) {
        this.discoveredRenderId =
          caps.audioDefaultOutputDeviceId > 0
            ? `macos-coreaudio-${caps.audioDefaultOutputDeviceId}`
            : "macos-default-render";
        this.discoveredRenderName =
          caps.audioDefaultOutputDeviceName || "macOS Default Output (CoreAudio)";
        if (this.defaultRenderId === null) {
          this.defaultRenderId = this.discoveredRenderId;
        }
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  listDevices(): AudioDeviceInfo[] {
    this.refreshDiscoveredDevice();
    return [
      makePhysicalRenderDevice(this.discoveredRenderId, this.discoveredRenderName),
      ...defaultVirtualAudioDevices(),
    ];
  }

  getDefaultDeviceId(flow: AudioFlow, _role: AudioEndpointRole): string | null {
    if (flow === "render") {
      if (this.defaultRenderId === null) this.refreshDiscoveredDevice();
      return this.defaultRenderId ?? this.discoveredRenderId;
    }
    return this.defaultCaptureId;
  }

  setDefaultDeviceId(flow: AudioFlow, role: AudioEndpointRole, deviceId: string): boolean {
    this.commands.push({
      command: "macos.setDefaultDeviceId",
      args: [flow, role, deviceId],
      dryRun: this.dryRun,
    });
    if (flow === "render") this.defaultRenderId = deviceId;
    else this.defaultCaptureId = deviceId;
    return true;
  }

  setChannelVolume(deviceId: string, volume01: number, muted: boolean): boolean {
    this.commands.push({
      command: "macos.setHostMute",
      args: [deviceId, String(clamp(volume01, 0, 1)), String(muted)],
      dryRun: this.dryRun,
    });
    if (this.dryRun) return true;
    let res: NativeMacOsMuteResult | boolean;
    try {
      const mod = this.macosLoader();
      res = mod.setMacOsHostMute(Boolean(muted));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = `macos setMacOsHostMute(${muted}) failed: ${msg}`;
      throw new Error(this.lastError);
    }
    const ok = typeof res === "boolean" ? res : Boolean(res && res.ok !== false);
    if (!ok) {
      this.lastError = `macos setMacOsHostMute(${muted}) returned false`;
      throw new Error(this.lastError);
    }
    this.lastError = null;
    return true;
  }
}

// ===========================================================================
// Linux PulseAudio / PipeWire Adapter (`pactl`, argv-only `shell: false`)
// ===========================================================================

export function parsePactlShortList(
  stdout: string,
  flow: AudioFlow,
  defaultName: string | null,
  nullSinkName: string,
): AudioDeviceInfo[] {
  const out: AudioDeviceInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\t+|\s{2,}/);
    const name = (cols[1] ?? line.split(/\s+/)[1] ?? "").trim();
    if (!name) continue;
    // Skip sink monitors when listing capture devices unless it is our privacy monitor.
    if (flow === "capture" && name.endsWith(".monitor") && name !== `${nullSinkName}.monitor`) {
      continue;
    }
    const driver = (cols[2] ?? "").trim();
    const isDefault = defaultName !== null && name === defaultName;
    const isVirtual = name === nullSinkName || name === `${nullSinkName}.monitor` || driver.includes("null");
    out.push({
      id: name,
      flow,
      friendlyName: name,
      isVirtual,
      supports48k16: true,
      volumeControl: true,
      minVolume: 0,
      maxVolume: 255,
      isDefaultForRole: isDefault ? { ...DEFAULT_ROLES_TRUE } : { ...DEFAULT_ROLES_FALSE },
    });
  }
  return out;
}

export class LinuxPactlAudioRoutingBackend implements PlatformAudioRoutingBackend {
  readonly platform: AudioRoutingPlatform = "linux";
  readonly dryRun: boolean;
  readonly pactlPath: string;
  readonly nullSinkName: string;
  readonly commands: RecordedAudioCommand[] = [];

  private readonly runner: CommandRunner;
  private readonly hasCustomRunner: boolean;
  private lastError: string | null = null;
  private nullSinkModuleIndex: number | null = null;
  private defaultRenderId = "linux-default-sink";
  private defaultCaptureId = "yoyoremote-virtual-microphone";

  constructor(
    opts: Pick<
      PlatformAudioRoutingBackendOptions,
      "dryRun" | "pactlPath" | "runner" | "nullSinkName"
    > = {},
  ) {
    this.dryRun = opts.dryRun ?? !isOsExecEnabled();
    this.pactlPath = opts.pactlPath ?? "pactl";
    this.nullSinkName = opts.nullSinkName ?? "yoyoremote-privacy";
    this.hasCustomRunner = typeof opts.runner === "function";
    this.runner = opts.runner ?? createArgvCommandRunner({ timeoutMs: 5000 });
  }

  getCapabilityStatus(): AudioRoutingBackendCapability {
    return {
      platform: this.platform,
      backend: "linux-pactl",
      available: this.lastError === null,
      dryRun: this.dryRun,
      lastError: this.lastError,
    };
  }

  getNullSinkModuleIndex(): number | null {
    return this.nullSinkModuleIndex;
  }

  getRecoverySnapshot(): AudioBackendRecoveryMetadata {
    return {
      nullSinkName: this.nullSinkName,
      nullSinkModuleIndex: this.nullSinkModuleIndex,
    };
  }

  private execPactl(args: string[], description: string): CommandRunResult {
    this.commands.push({
      command: this.pactlPath,
      args: [...args],
      dryRun: this.dryRun,
      description,
    });
    if (this.dryRun) {
      return { ok: true, stdout: "", stderr: "", exitCode: 0 };
    }
    const spec: CommandSpec = {
      cmd: this.pactlPath,
      args: [...args],
      description,
    };
    return this.runner(spec);
  }

  private resolveRenderTarget(deviceId: string): string {
    if (deviceId === "yoyoremote-virtual-speakers") return this.nullSinkName;
    if (deviceId === "linux-default-sink") return "@DEFAULT_SINK@";
    return deviceId;
  }

  private resolveCaptureTarget(deviceId: string): string {
    if (deviceId === "yoyoremote-virtual-microphone") {
      return `${this.nullSinkName}.monitor`;
    }
    return deviceId;
  }

  listDevices(): AudioDeviceInfo[] {
    if (this.dryRun && !this.hasCustomRunner) {
      return [
        makePhysicalRenderDevice(this.defaultRenderId, "Linux Default Sink (PulseAudio/PipeWire)"),
        ...defaultVirtualAudioDevices(),
      ];
    }
    const defSinkRes = this.execPactl(["get-default-sink"], "query default PulseAudio sink");
    const defSink =
      defSinkRes.ok && defSinkRes.stdout?.trim()
        ? defSinkRes.stdout.trim().split(/\s+/)[0] ?? null
        : null;
    if (defSink) this.defaultRenderId = defSink;

    const defSrcRes = this.execPactl(["get-default-source"], "query default PulseAudio source");
    const defSrc =
      defSrcRes.ok && defSrcRes.stdout?.trim()
        ? defSrcRes.stdout.trim().split(/\s+/)[0] ?? null
        : null;
    if (defSrc) this.defaultCaptureId = defSrc;

    const sinksRes = this.execPactl(["list", "short", "sinks"], "list PulseAudio sinks");
    const sourcesRes = this.execPactl(["list", "short", "sources"], "list PulseAudio sources");

    if (!sinksRes.ok) {
      this.lastError = `pactl list short sinks failed: ${sinksRes.stderr || `exit ${sinksRes.exitCode ?? 1}`}`;
      return [
        makePhysicalRenderDevice(this.defaultRenderId, "Linux Default Sink (PulseAudio/PipeWire)"),
        ...defaultVirtualAudioDevices(),
      ];
    }

    const devices: AudioDeviceInfo[] = [
      ...parsePactlShortList(sinksRes.stdout ?? "", "render", defSink, this.nullSinkName),
      ...(sourcesRes.ok
        ? parsePactlShortList(sourcesRes.stdout ?? "", "capture", defSrc, this.nullSinkName)
        : []),
    ];

    if (!devices.some((d) => d.flow === "render" && !d.isVirtual)) {
      devices.unshift(
        makePhysicalRenderDevice(this.defaultRenderId, "Linux Default Sink (PulseAudio/PipeWire)"),
      );
    }
    for (const v of defaultVirtualAudioDevices()) {
      if (!devices.some((d) => d.id === v.id)) {
        devices.push(v);
      }
    }
    this.lastError = null;
    return devices;
  }

  getDefaultDeviceId(flow: AudioFlow, _role: AudioEndpointRole): string | null {
    if (this.dryRun) {
      return flow === "render" ? this.defaultRenderId : this.defaultCaptureId;
    }
    const subcmd = flow === "render" ? "get-default-sink" : "get-default-source";
    const res = this.execPactl([subcmd], `query ${subcmd}`);
    if (!res.ok) {
      this.lastError = `pactl ${subcmd} failed: ${res.stderr || `exit ${res.exitCode ?? 1}`}`;
      return flow === "render" ? this.defaultRenderId : this.defaultCaptureId;
    }
    const name = res.stdout?.trim().split(/\s+/)[0] ?? null;
    if (name) {
      if (flow === "render") this.defaultRenderId = name;
      else this.defaultCaptureId = name;
    }
    return name;
  }

  setDefaultDeviceId(flow: AudioFlow, _role: AudioEndpointRole, deviceId: string): boolean {
    const subcmd = flow === "render" ? "set-default-sink" : "set-default-source";
    const target =
      flow === "render"
        ? this.resolveRenderTarget(deviceId)
        : this.resolveCaptureTarget(deviceId);
    const res = this.execPactl([subcmd, target], `switch default ${flow} to ${target}`);
    if (!res.ok) {
      this.lastError = `pactl ${subcmd} ${target} failed: ${res.stderr || `exit ${res.exitCode ?? 1}`}`;
      throw new Error(this.lastError);
    }
    if (flow === "render") this.defaultRenderId = deviceId;
    else this.defaultCaptureId = deviceId;
    this.lastError = null;
    return true;
  }

  setChannelVolume(deviceId: string, volume01: number, muted: boolean): boolean {
    const target = this.resolveRenderTarget(deviceId);
    const pct = `${Math.round(clamp(volume01, 0, 1) * 100)}%`;

    const muteRes = this.execPactl(
      ["set-sink-mute", target, muted ? "1" : "0"],
      `${muted ? "mute" : "unmute"} sink ${target}`,
    );
    if (!muteRes.ok) {
      this.lastError = `pactl set-sink-mute ${target} failed: ${muteRes.stderr || `exit ${muteRes.exitCode ?? 1}`}`;
      throw new Error(this.lastError);
    }

    const volRes = this.execPactl(
      ["set-sink-volume", target, pct],
      `set sink ${target} volume to ${pct}`,
    );
    if (!volRes.ok) {
      this.lastError = `pactl set-sink-volume ${target} failed: ${volRes.stderr || `exit ${volRes.exitCode ?? 1}`}`;
      throw new Error(this.lastError);
    }
    this.lastError = null;
    return true;
  }

  setCaptureSubstitution(
    enabled: boolean,
    _virtualRenderId: string,
    _virtualCaptureId: string,
  ): boolean {
    if (enabled) {
      if (this.nullSinkModuleIndex !== null) return true;
      const loadArgs = [
        "load-module",
        "module-null-sink",
        `sink_name=${this.nullSinkName}`,
        "sink_properties=device.description=YoYoRemote_Privacy_Sink",
      ];
      const loadRes = this.execPactl(loadArgs, `load privacy null-sink ${this.nullSinkName}`);
      if (!loadRes.ok) {
        this.lastError = `pactl load-module module-null-sink failed: ${loadRes.stderr || `exit ${loadRes.exitCode ?? 1}`}`;
        throw new Error(this.lastError);
      }
      if (this.dryRun) {
        this.nullSinkModuleIndex = 0;
        return true;
      }
      const parsed = Number.parseInt((loadRes.stdout ?? "").trim().split(/\s+/)[0] ?? "", 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        this.lastError = `pactl load-module returned unparseable index "${(loadRes.stdout ?? "").trim()}"`;
        throw new Error(this.lastError);
      }
      this.nullSinkModuleIndex = parsed;

      const switchRes = this.execPactl(
        ["set-default-sink", this.nullSinkName],
        `route default sink to privacy null-sink ${this.nullSinkName}`,
      );
      if (!switchRes.ok) {
        // Avoid leaking the loaded null-sink module if switching fails.
        const idx = this.nullSinkModuleIndex;
        this.nullSinkModuleIndex = null;
        this.execPactl(["unload-module", String(idx)], `cleanup privacy null-sink module ${idx}`);
        this.lastError = `pactl set-default-sink ${this.nullSinkName} failed: ${switchRes.stderr || `exit ${switchRes.exitCode ?? 1}`}`;
        throw new Error(this.lastError);
      }
      this.lastError = null;
      return true;
    }

    // Disable: unload the null-sink module if we loaded one (idempotent).
    if (this.nullSinkModuleIndex === null) return true;
    const idx = this.nullSinkModuleIndex;
    this.nullSinkModuleIndex = null;
    const unloadRes = this.execPactl(
      ["unload-module", String(idx)],
      `unload privacy null-sink module ${idx}`,
    );
    if (!unloadRes.ok) {
      this.lastError = `pactl unload-module ${idx} failed: ${unloadRes.stderr || `exit ${unloadRes.exitCode ?? 1}`}`;
      throw new Error(this.lastError);
    }
    this.lastError = null;
    return true;
  }
}

// ===========================================================================
// Platform Factory
// ===========================================================================

export function createPlatformAudioRoutingBackend(
  opts: PlatformAudioRoutingBackendOptions = {},
): PlatformAudioRoutingBackend {
  const platform = detectAudioRoutingPlatform(opts.platform);
  const dryRun = opts.dryRun ?? !isOsExecEnabled();
  if (platform === "windows") {
    return new Win32AudioRoutingBackend({ dryRun, win32Loader: opts.win32Loader });
  }
  if (platform === "macos") {
    return new MacOsAudioRoutingBackend({ dryRun, macosLoader: opts.macosLoader });
  }
  return new LinuxPactlAudioRoutingBackend({
    dryRun,
    pactlPath: opts.pactlPath,
    runner: opts.runner,
    nullSinkName: opts.nullSinkName,
  });
}
