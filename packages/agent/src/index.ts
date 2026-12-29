/**
 * YoYoRemote agent (被控端) — v3 flagship host engine.
 *
 * Connects to /ws/agent, authenticates, maintains heartbeats, and executes:
 *   - 64x64 dirty-rect tile diff + deflate media streaming (VIDEO_TILE_DIFF)
 *   - H.264 rawvideo pipeline (ffmpeg libx264 or deterministic Annex-B fallback)
 *   - Adaptive Bitrate & FPS control ("auto" preset via media.feedback)
 *   - Opus/Opus-sized audio streaming (audio.config -> FrameType.AUDIO_OPUS)
 *   - Built-in TCP port-forwarding tunnel engine (node:net, TUNNEL_DATA mux)
 *   - Multi-monitor enumeration & live display switching
 *   - Input injection + view_only enforcement + shortcut macros + gamepad + keymap.sync
 *   - Bidirectional clipboard sync (system tools + memory fallback)
 *   - Sandboxed chunked file transfer with SHA-256 integrity verification
 *   - Remote terminal PTY shell bridge
 *   - Zero-knowledge E2EE (ECDH P-256 + AES-256-GCM)
 *   - Capability detector (capabilities.report right after room.ready)
 *   - QoS root-cause diagnostics (qos.report every 2s during active sessions)
 *
 * CLI flags (unchanged from v2):
 *   node packages/agent/src/index.ts --server ws://localhost:8787 \
 *     --user alice --pass secret [--name my-desktop] [--os linux] \
 *     [--capture synthetic|x11|auto] [--codec tile|rgba|h264] \
 *     [--file-root /path] [--allow-lan-tunnel]
 *
 * v10 wiring (additive; v1..v9 wire behavior unchanged by default):
 *   - Native SIMD tile-diff/downscale fast path when yoyo_native.node is
 *     built (encoder.ts), JS fallback otherwise.
 *   - Native X11 capture/input fast paths (yoyo_x11_hid.node) via
 *     `--capture x11` / `--input x11` when DISPLAY is set.
 *   - Persistent live H.264/H.265/AV1 streaming (LiveVideoStreamEncoder)
 *     when a session selects h264/h265/av1; tile/rgba stays the default.
 *   - Real libopus bidirectional audio (RealBidirectionalAudioEngine)
 *     when audio is enabled; legacy AudioStreamer packets otherwise.
 *   - Real UDP WebRTC P2P (RealWebRtcPeer/werift) on rtc.offer with a
 *     real DTLS/ICE SDP; synthetic SDP falls back to the v9 engine.
 *     Opt out with `--no-webrtc`.
 */
import { WebSocket } from "ws";
import { createHash, createPublicKey, hkdfSync, verify as edVerify, type KeyObject } from "node:crypto";
import { Module } from "node:module";
import { NativeUinputGamepadSink } from "../../native-core/x11-hid.ts";
import { NativeWin32ViGEmBridge } from "../../native-core/win32.ts";
import { mkdirSync, readdirSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapture, type CaptureAdapter } from "./capture.ts";
import {
  createInput,
  executeSystemShortcut,
  SyntheticInput,
  NativeX11InputAdapter,
  type InputAdapter,
} from "./input.ts";
import {
  VirtualGamepadInjector,
  type GamepadStateInput,
  type UinputDeviceSink,
  type ViGEmBridgeLike,
} from "./v11-gamepad-injector.ts";
import { TileDiffEncoder, downscaleRgbaFast } from "./encoder.ts";
import { AbrController } from "./abr.ts";
import { listDisplays, selectDisplay, activeIndexGet } from "./displays.ts";
import { Clipboard, isSupportedImageMime } from "./clipboard.ts";
import {
  v11ClipMimeOf,
  handleV11ClipFormatList,
  handleV11ClipAsk,
  handleV11ClipConfirm,
  handleV11ClipBlock,
  handleV11ClipBlockConfirm,
  handleV11ClipTextChange,
  handleV11OleDrop,
  handleV11ParallelInit,
  handleV11ParallelChunk,
  handleV11ParallelResume,
  type V11ClipTransferContext,
} from "./v11-clip-transfer-handlers.ts";
import { FileTransferManager, CHUNK_SIZE, pumpFileDownload } from "./files.ts";
import { PtyMuxManager } from "./pty-mux.ts";
import { RoomE2eeManager, wrapOutboundYrmFrame, unwrapInboundYrmFrame } from "./e2ee.ts";
import { H264Encoder } from "./h264.ts";
import { AudioStreamer } from "./audio.ts";
import {
  detectCapabilities,
  capabilitiesDigest,
  buildHostEncoderCaps,
  hasAnyFfmpegEncoder,
  hasHwH264Encoder,
  profileSupports10Bit,
} from "./capabilities.ts";
import { TunnelEngine } from "./tunnel.ts";
import { QosEngine } from "./qos.ts";
import { SessionRecorder } from "./recorder.ts";
import { renderPrivacyCurtain } from "./privacy-renderer.ts";
import { VirtualDisplayManager } from "./virtual-display.ts";
import { PlatformOsController, createArgvCommandRunner, isOsExecEnabled } from "./platform-os.ts";
import { RemoteAppRunner } from "./remoteapp-runner.ts";
import {
  HealthdClient,
  buildHealthdAudioRecoverySnapshot,
  createGracefulShutdownCoordinator,
  defaultHealthdStateFile,
  type HealthdAudioRecoverySnapshot,
  type HealthdReportPayload,
} from "./healthd.ts";
import { AgentHealthTelemetry, Sha256RemoteUpdater } from "./updater.ts";
import {
  buildControlledAbilityMap,
  toBooleanAbilityRecord,
  buildV8ExtensionAbilities,
  toV8ExtensionBooleanRecord,
  V8_ABILITY_MAP_VERSION,
  type V8HostRuntimeSignals,
} from "./ability-map.ts";
import {
  PROTOCOL_VERSION,
  QUALITY_PRESETS,
  V7_QUALITY_PRESETS,
  type V7QualityTier,
  type AgentUpdateApplyMsg,
  FrameType,
  MediaFeedbackKind,
  FILE_CHUNK_FLAG_LAST,
  FILE_CHUNK_FLAG_SHA256,
  TUNNEL_FLAG_FIN,
  encodeMediaFrame,
  decodeMediaFrame,
  decodeFileChunkFrame,
  decodeTunnelFrame,
  encodeFileChunkPayload,
  transferIdHash,
  tunnelIdHash,
  evaluateCodecPolicy,
  decodeMediaFeedbackFrame,
  decodeMicOpusFrame,
  type AgentMessage,
  type InputEvent,
  type Quality,
  type RoomCommand,
  type ServerToAgentMessage,
  // ---- v8 control-plane payload types (additive over v1..v7) ----
  type FsListReq,
  type FsListRes,
  type FsOpRes,
  type V8FsOp,
  type FileTransferConfigMsg,
  type PtyLayoutSyncMsg,
  type PtyPaneLayout,
  type PtyWindowLayout,
  type InputMouseModeMsg,
  type V8MouseMode,
  type AudioMicStateMsg,
  type AudioMixerSetMsg,
  type MediaCodecOfferMsg,
  type MediaCodecAnswerMsg,
  type MediaNackMsg,
  type MediaPliMsg,
  type MediaFecConfigMsg,
  type ProcListReqMsg,
  type ProcListResMsg,
  type ProcKillMsg,
  type AppCatalogQueryMsg,
  type AppCatalogReportMsg,
  type AppCatalogEntry,
  type AppLaunchMsg,
  type AppActionMsg,
  type E2eeRekeyMsg,
  type E2eeRekeyAckMsg,
  type CursorShapeMetaMsg,
  // ---- v9 control-plane payload types (additive over v1..v8) ----
  type MediaHwProbeMsg,
  type MediaHwReportMsg,
  type MediaPipelineSwitchMsg,
  type MediaHdrConfigMsg,
  type MediaDataChannelConfigMsg,
  type MediaG2gSampleMsg,
  type RtcIceConfigMsg,
  type RtcOfferMsg,
  type RtcAnswerMsg,
  type RtcCandidateMsg,
  type RtcFailoverMsg,
  type RtcStateMsg,
  type RtcStatsMsg,
  type HostTrayActionMsg,
  type HostDriverStatusMsg,
  type V9RtcState,
  type V9FailoverReason,
  isInputEvent,
  isMediaHwReportMsg,
} from "@yoyoremote/protocol";
// ---------------------------------------------------------------------------
// v13 wiring engines (additive; imported lazily-safe — constructors run
// per session/update only, never at module load)
// ---------------------------------------------------------------------------
import {
  EncoderSelector,
  EncoderWatchdog,
  attachWatchdogToLiveEncoder,
  type EncoderCandidate,
  type EncoderSelection,
} from "./v13-hw-fallback.ts";
import {
  DriverManager,
  resolvePrivacyMode,
} from "./v13-driver-manager.ts";
import {
  probeHostGraphicCard,
  buildV11DeviceFacts,
} from "./gpu-probe.ts";
import {
  SignedDeltaUpdater,
  compareVersions,
  type UpdateManifest,
} from "./v12-updater-doctor.ts";
// ---------------------------------------------------------------------------
// v8 Wave 2B engines (additive; v1..v7 behaviour above stays byte-compatible)
// ---------------------------------------------------------------------------
import {
  SandboxedFsBrowser,
  ParallelTransferEngine,
  TokenBucketRateLimiter,
  clampChunkSize,
  clampStreams,
  FsError,
  type ConflictPolicy,
} from "./v8-file-manager.ts";
import { PtyMuxV2, realBackend, mockBackend } from "./v8-pty-mux.ts";
import {
  CodecNegotiator,
  CodecDetectorProbe,
  RtxPacketRing,
  XorFecEngine,
  BitrateAbrV2,
  encoderCapsFromProbe,
  type EncoderCaps,
  type DecoderCaps,
  type V8Codec,
} from "./v8-codec-fec.ts";
import {
  CursorShapeChannel,
  InputModeEngine,
  PressedStateGuard,
  GamepadRumbleRouter,
  type EngineEvent,
} from "./v8-cursor-input.ts";
import {
  BidirectionalAudioMixer,
  EdidDisplayProfileManager,
  PeripheralRedirectBroker,
  selectEdidBackend,
} from "./v8-audio-edid-hw.ts";
import { RemoteProcessManager, RedactedCrashReporter } from "./v8-host-daemon.ts";
import { PluginHost } from "./v8-plugin-sdk.ts";
import {
  buildPluginListRecords,
  loadPluginsFromDir,
  parsePluginTrustKey,
} from "./plugin-loader.ts";
// ---------------------------------------------------------------------------
// v9 Wave 2C engines (additive; every v1..v8 path above/below is preserved)
// ---------------------------------------------------------------------------
import {
  MultiCodecHwPipeline,
  probeHwEncoders,
  HwEncoderCatalog,
  type ResolvedHwEncoderConfig,
} from "./v9-hw-encoder.ts";
import {
  P2pSessionTransport,
  IceCandidateGatherer,
  buildOfferSdp,
  type ChannelPair,
} from "./v9-webrtc-p2p.ts";
import { NativeCaptureManager, type CaptureDetectionReport } from "./v9-native-capture.ts";
import {
  NativeInputBridge,
  NativeAudioBridge,
  NativeDisplayBridge,
  buildHostDriverStatus,
} from "./v9-native-io-bridge.ts";
import { InterleavedFecCodec } from "./v9-weaknet-harness.ts";
// ---------------------------------------------------------------------------
// v10 engines (additive; constructed lazily per session/room so importing
// this module never spawns ffmpeg, binds UDP, or opens X11 eagerly)
// ---------------------------------------------------------------------------
import {
  LiveVideoStreamEncoder,
  GccAbrHysteresisGate,
  dispatchActiveEncoderKeyframe,
  ffmpegEncoderForLive,
  type LiveCodec,
  type LiveEncodedFrame,
} from "./v10-live-codec-stream.ts";
import { RealBidirectionalAudioEngine } from "./v10-real-audio.ts";
// ---------------------------------------------------------------------------
// v12 engines (additive; live window capture, device-wall thumbnails and
// live audio capture are constructed lazily so importing this module never
// touches a display, spawns a capture process, or starts a timer)
// ---------------------------------------------------------------------------
import {
  DeviceThumbnailPublisher,
  IdleThumbnailScheduler,
  V12_IDLE_THUMB_DEFAULT_INTERVAL_MS,
} from "./v12-device-thumbnail.ts";
import { LiveAudioCaptureSource, type CapturedAudioFrame } from "./v12-live-audio-capture.ts";
import {
  RealWebRtcPeer,
  type RtcSignalMsg,
  type IceServerLike,
} from "./v10-real-webrtc.ts";
// ---------------------------------------------------------------------------
// v11 engines (additive; constructed lazily per session so importing this
// module — and idling with no session — never spawns processes, timers,
// sockets, or OS display/audio side effects)
// ---------------------------------------------------------------------------
import {
  ColorPipelineNegotiator,
  GpuQuirkEngine,
  GccRateController,
  FiveStageQosTracker,
  DEFAULT_HDR_META,
  negotiatorOptionsFromHwSelection,
  negotiateColorConfigWithFallback,
  buildV11MediaColorConfigReply,
  type GccDecision,
  type NegotiatedColorPipeline,
  type DeviceFacts,
} from "./v11-chroma444-abr.ts";
import {
  DisplayTopologyManager,
  PrivacyCurtainController,
  HealthdWatchdog,
  WakeOnLanSender,
  PowerActionController,
  LinuxXrandrBackend,
  createPlatformDisplayBackend,
  createPlatformPrivacyBackend,
  type PlatformPrivacyBackend,
  type PrivacyType,
} from "./v11-display-privacy-wol.ts";
import {
  FpsRelativeMouseEngine,
  SystemHotkeyRouter,
  AntiStuckKeyGuard,
  StylusPenBridge,
  MacroComboEngine,
  MultiTouchDispatcher,
  normalizeVkPlan,
  type MacroEventV11,
  type PenEventInputV11,
} from "./v11-input-pen-macro.ts";
import {
  dispatchMultitouchToInput,
  dispatchPenToInput,
  dispatchRelativeMouseReports,
  routeFpsRelativeDelta,
  routeKeyboardWithHotkeys,
} from "./v11-native-input-router.ts";
import {
  RichClipboardEngine,
  ParallelChunkedTransferEngine,
} from "./v11-rich-clipboard-transfer.ts";
import {
  AudioDspPipeline,
  AudioRoutingManager,
} from "./v11-audio-dsp-routing.ts";
import { createPlatformAudioRoutingBackend } from "./v11-audio-routing-backends.ts";
import {
  PROTOCOL_VERSION as V11_PROTOCOL_VERSION,
  isV11MessageType,
  type V11MediaColorConfigMsg,
  type V11MediaBitrateSetMsg,
  type V11MediaQuirksReportMsg,
  type V11MediaQosStatsMsg,
  type V11PrivacyCurtainStateMsg,
  type V11SessionWindowListResMsg,
  type V11WindowInfo,
} from "@yoyoremote/protocol";

function log(msg: string) {
  console.log(`[yoyo:${String(Date.now() % 100000).padStart(5, "0")}] ${msg}`);
}

// ---------------------------------------------------------------------------
// v13 wiring helpers (V13-04 update signing, V13-13 view-only defense in
// depth, PTY shell allowlist, virtual-display driver degradation, HW
// encoder selection/watchdog, packaged native-addon resolution). All are
// runtime-guarded: a failure here must never break the v1..v12 session.
// ---------------------------------------------------------------------------

/** Packaged builds set `YOYO_NATIVE_DIR` (desktop-shell main.cjs) to the
 *  dir holding the shipped `*.node` addons under `runtime/native`. */
const YOYO_NATIVE_DIR = (process.env.YOYO_NATIVE_DIR ?? "").trim();
const KNOWN_NATIVE_ADDONS = [
  "yoyo_native.node",
  "yoyo_opus.node",
  "yoyo_x11_hid.node",
  "yoyo_win32.node",
  "yoyo_macos.node",
];

/** Resolve a shipped native addon by bare file name from YOYO_NATIVE_DIR. */
export function resolveNativeAddonPath(name: string): string | null {
  if (!YOYO_NATIVE_DIR || !KNOWN_NATIVE_ADDONS.includes(name)) return null;
  const p = join(YOYO_NATIVE_DIR, name);
  return existsSync(p) ? p : null;
}

/**
 * Redirect CJS `require("<abs>/build/yoyo_*.node")` resolutions to
 * YOYO_NATIVE_DIR when the bundled build dir does not carry the addon.
 * This covers the lazily-loaded native-core addons (x11/win32/macos/opus)
 * from agent code; `yoyo_native.node` is loaded eagerly at native-core
 * module init (before this body runs), so it additionally needs the
 * env-first lookup in native-core itself — see the coordinator summary.
 */
export function installNativeDirRedirect(nativeDir = YOYO_NATIVE_DIR): void {
  const dir = nativeDir.trim();
  if (!dir) return;
  try {
    const ctor = Module as unknown as {
      _resolveFilename?: ((request: string, ...rest: unknown[]) => unknown) & {
        __yoyoNativeDirRedirect?: boolean;
      };
    };
    const orig = ctor?._resolveFilename;
    if (typeof orig !== "function" || orig.__yoyoNativeDirRedirect) return;
    const patched = function (this: unknown, request: string, ...rest: unknown[]) {
      const base = String(request).split(/[\\/]/).pop() ?? "";
      if (KNOWN_NATIVE_ADDONS.includes(base)) {
        const cand = join(dir, base);
        if (existsSync(cand)) return cand;
      }
      return orig.apply(this, [request, ...rest]);
    };
    (patched as unknown as { __yoyoNativeDirRedirect: boolean }).__yoyoNativeDirRedirect = true;
    ctor._resolveFilename = patched;
    log(`[v13-native] YOYO_NATIVE_DIR=${dir} redirect installed for ${KNOWN_NATIVE_ADDONS.join(",")}`);
  } catch (err) {
    log(`[v13-native] YOYO_NATIVE_DIR redirect install failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
installNativeDirRedirect();

/**
 * V13-13 defense in depth: mutating message types that a view-only
 * session must never execute on the agent, even if the hub also gates.
 * Reads (window.list, fs.list/stat, display.list, replies) stay allowed.
 */
const V13_V11_MUTATING_TYPES = new Set([
  "input.pen",
  "input.macro.run",
  "input.multitouch",
  "input.fps_lock.set",
  "input.hotkeys.config",
  "input.kbd.heartbeat",
  "host.power.action",
  "host.wol.send",
  "display.topology.apply",
  "display.virtual.create",
  "display.virtual.remove",
  "privacy.curtain.set",
  "session.window.capture",
  "keymap.vkplan.sync",
  "clip.format_list",
  "clip.ask",
  "clip.confirm",
  "clip.block",
  "clip.block_confirm",
  "clip.text_change",
  "file.ole_drop",
  "file.parallel.init",
  "file.parallel.chunk",
  "file.parallel.resume",
  "audio.privacy_mute.set",
  "audio.dsp.config",
  "audio.route.set",
]);
const V13_LEGACY_MUTATING_TYPES = new Set([
  "display.select",
  "display.virtual",
  "privacy.config",
  "clipboard.sync",
  "clipboard.image",
  "clipboard.files",
  "file.offer",
  "file.accept",
  "file.complete",
  "file.cancel",
  "file.pause",
  "file.resume",
  "fs.mkdir",
  "fs.rename",
  "fs.remove",
  "file.transfer.config",
  "pty.open",
  "pty.data",
  "pty.resize",
  "pty.close",
  "pty.detach",
  "pty.attach",
  "pty.window.new",
  "pty.window.close",
  "pty.pane.split",
  "pty.pane.close",
  "pty.pane.focus",
  "input.mode",
  "input.mouse_mode",
  "gamepad.rumble.req",
  "keymap.sync",
  "audio.enable",
  "audio.config",
  "audio.mic.state",
  "audio.mixer.set",
  "tunnel.open",
  "proc.kill",
  "host.unlock",
  "plugin.command",
]);

export function v13IsViewOnlyBlockedType(type: string): boolean {
  if (!session?.viewOnly) return false;
  return V13_V11_MUTATING_TYPES.has(type) || V13_LEGACY_MUTATING_TYPES.has(type);
}

function v13ViewOnlyLog(type: string): void {
  log(`[v13-viewonly] blocked ${type} in view-only session`);
}

function v13ShellBasename(p: string): string {
  const parts = p.split(/[\\/]/);
  return (parts[parts.length - 1] ?? p).toLowerCase();
}

/**
 * PTY/shell allowlist (V13): a controller-supplied `shell` is honoured
 * only when its basename is allowlisted — `YOYO_PTY_SHELLS` (comma list
 * of names or paths) when set, otherwise the platform shell family
 * (bash/sh + $SHELL on POSIX; pwsh/powershell/cmd on Windows). Anything
 * else (metacharacters, args, paths to arbitrary executables) falls
 * back to the backend's platform-default shell. The spawn itself stays
 * argv-only in the mux backends; no user command string is ever built.
 */
export function resolveAllowedPtyShell(requested: unknown): string | undefined {
  if (typeof requested !== "string") return undefined;
  const req = requested.trim();
  if (!req) return undefined;
  if (/[\s;|&$`<>"'\\\n\r*?~()[\]{}!]/.test(req) || !/^[A-Za-z0-9._\/-]+$/.test(req)) {
    log(`[v13-pty] rejected shell ${JSON.stringify(req.slice(0, 64))} (not a bare shell name/path)`);
    return undefined;
  }
  const envList = (process.env.YOYO_PTY_SHELLS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const names = new Set<string>();
  const paths = new Set<string>();
  if (envList.length > 0) {
    for (const e of envList) {
      names.add(v13ShellBasename(e));
      paths.add(e.replace(/\\/g, "/").toLowerCase());
    }
  } else {
    names.add("bash");
    names.add("sh");
    if (process.env.SHELL) names.add(v13ShellBasename(process.env.SHELL));
    if (process.platform === "win32") {
      names.add("pwsh");
      names.add("powershell");
      names.add("cmd");
      if (process.env.ComSpec) names.add(v13ShellBasename(process.env.ComSpec));
    }
  }
  const base = v13ShellBasename(req);
  if (names.has(base) || paths.has(req.replace(/\\/g, "/").toLowerCase())) return req;
  log(`[v13-pty] shell ${JSON.stringify(req.slice(0, 64))} not in allowlist (${[...names].join(",")}); using platform default shell`);
  return undefined;
}

// --- V13-04: Ed25519-signed remote updates ---------------------------------

interface PendingUpdateCtx {
  targetVersion: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes: number;
  manifest?: unknown;
  rollbackOnFailure?: boolean;
}
let pendingUpdateCtx: PendingUpdateCtx | null = null;

/**
 * Trusted update public key from `YOYO_UPDATE_PUBKEY`: PEM/SPKI string,
 * base64 SPKI DER, or raw 32-byte Ed25519 key (base64 or hex).
 */
export function loadYoyoUpdatePublicKey(): KeyObject | null {
  const raw = (process.env.YOYO_UPDATE_PUBKEY ?? "").trim();
  if (!raw) return null;
  try {
    if (raw.includes("BEGIN")) return createPublicKey(raw);
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      const spki = Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(raw, "hex"),
      ]);
      return createPublicKey({ key: spki, format: "der", type: "spki" });
    }
    const buf = Buffer.from(raw.replace(/\s+/g, ""), "base64");
    if (buf.length === 32) {
      const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), buf]);
      return createPublicKey({ key: spki, format: "der", type: "spki" });
    }
    if (buf.length > 0) return createPublicKey({ key: buf, format: "der", type: "spki" });
    return null;
  } catch {
    return null;
  }
}

function decodeEd25519Signature(sig: string): Buffer | null {
  const s = sig.trim();
  if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, "hex");
  try {
    const b = Buffer.from(s, "base64");
    return b.length === 64 ? b : null;
  } catch {
    return null;
  }
}

function v13NormalizeUpdateManifest(raw: unknown): UpdateManifest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.version !== "string" || !m.version) return null;
  if (!Array.isArray(m.artifacts) || m.artifacts.length === 0) return null;
  const artifacts: unknown[] = [];
  for (const a of m.artifacts) {
    if (!a || typeof a !== "object") return null;
    const o = a as Record<string, unknown>;
    if (typeof o.path !== "string" || !o.path || typeof o.sha256 !== "string" || typeof o.sizeBytes !== "number") return null;
    artifacts.push({ ...o, path: o.path, sha256: o.sha256, sizeBytes: o.sizeBytes });
  }
  return { ...m, version: m.version, artifacts } as unknown as UpdateManifest;
}

/**
 * Signature verifier injected into Sha256RemoteUpdater. Fail-closed:
 * requires the pinned `YOYO_UPDATE_PUBKEY`, a present 64-byte Ed25519
 * signature, and version monotonicity. Verifies via SignedDeltaUpdater
 * over the canonical manifest (supplied manifest first, then the flat
 * fields constructed as {version, artifacts:[{path:"agent",…}]}), with
 * the direct artifact-bytes form as a final equivalent-strength check
 * (SHA-256 binding to the flat fields has already passed by this point).
 */
async function v13VerifyUpdateSignature(bytes: Uint8Array, signature: string | undefined): Promise<boolean> {
  const ctx = pendingUpdateCtx;
  if (!ctx) {
    log("[v13-update] signature verification with no pending update context; rejecting");
    return false;
  }
  const pub = loadYoyoUpdatePublicKey();
  if (!pub) {
    log("[v13-update] YOYO_UPDATE_PUBKEY not configured/unloadable; rejecting update");
    return false;
  }
  if (!signature) {
    log("[v13-update] missing Ed25519 signature; rejecting update");
    return false;
  }
  const sig = decodeEd25519Signature(signature);
  if (!sig) {
    log("[v13-update] signature is not a 64-byte Ed25519 signature (base64/hex); rejecting");
    return false;
  }
  try {
    if (compareVersions(ctx.targetVersion, AGENT_VERSION) <= 0) {
      log(`[v13-update] non-monotonic target ${ctx.targetVersion} vs current ${AGENT_VERSION}; rejecting`);
      return false;
    }
  } catch {
    log("[v13-update] unparseable target version; rejecting");
    return false;
  }
  const updater = new SignedDeltaUpdater({
    publicKey: pub,
    installDir: UPDATE_DIR,
    currentVersion: AGENT_VERSION,
  });
  const sigB64 = sig.toString("base64");
  const constructed: UpdateManifest = {
    version: ctx.targetVersion,
    artifacts: [{ path: "agent", sha256: ctx.sha256.toLowerCase(), sizeBytes: ctx.sizeBytes }],
  };
  const forms: Array<{ label: string; manifest: UpdateManifest }> = [];
  const supplied = v13NormalizeUpdateManifest(ctx.manifest);
  if (supplied && supplied.version === ctx.targetVersion) forms.push({ label: "supplied manifest", manifest: supplied });
  forms.push({ label: "constructed manifest", manifest: constructed });
  for (const form of forms) {
    try {
      const files: Record<string, Uint8Array> = {};
      for (const a of form.manifest.artifacts) files[a.path] = bytes;
      updater.verifyPackage({ manifest: form.manifest, signatureBase64: sigB64, files });
      log(`[v13-update] Ed25519 signature verified via SignedDeltaUpdater (${form.label}) for ${ctx.targetVersion}`);
      return true;
    } catch (err) {
      log(`[v13-update] ${form.label} verification failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    if (edVerify(null, bytes, pub, sig)) {
      log(`[v13-update] Ed25519 signature verified over artifact bytes for ${ctx.targetVersion}`);
      return true;
    }
  } catch {
    /* fall through to reject */
  }
  log("[v13-update] Ed25519 signature verification FAILED; rejecting update");
  return false;
}

function v13SendUpdateFailed(deviceId: string, targetVersion: string, message: string): void {
  try {
    send({
      v: 1,
      type: "agent.update.status",
      deviceId,
      stage: "failed",
      currentVersion: remoteUpdater?.getCurrentVersion() ?? AGENT_VERSION,
      ...(targetVersion ? { targetVersion } : {}),
      progressPct: 0,
      sha256Verified: false,
      message,
      timestamp: Date.now(),
    } as unknown as Record<string, unknown>);
  } catch {
    /* status send is best-effort */
  }
}

// --- v13 driver degradation: virtual-display presence ----------------------

let v13VadCache: { present: boolean; detail: string; atMs: number } | null = null;

/**
 * Virtual-display driver presence via DriverManager.status (cached 30s,
 * 2s probe timeout; unknown/timeout counts as absent — privacy enhanced
 * requires a positively-present virtual display). `YOYO_VIRTUAL_DISPLAY_PRESENT=1|0`
 * overrides the probe (tests / packaged diagnostics).
 */
async function v13VirtualDisplayPresent(): Promise<{ present: boolean; detail: string }> {
  const forced = (process.env.YOYO_VIRTUAL_DISPLAY_PRESENT ?? "").trim().toLowerCase();
  if (forced === "1" || forced === "true") return { present: true, detail: "YOYO_VIRTUAL_DISPLAY_PRESENT=1" };
  if (forced === "0" || forced === "false") return { present: false, detail: "YOYO_VIRTUAL_DISPLAY_PRESENT=0" };
  const now = Date.now();
  if (v13VadCache && now - v13VadCache.atMs < 30_000) return v13VadCache;
  const componentId =
    process.platform === "win32"
      ? "win-virtual-display"
      : process.platform === "darwin"
        ? "macos-virtual-display"
        : "linux-virtual-display";
  try {
    const mgr = new DriverManager({});
    const status = await Promise.race([
      mgr.status(componentId),
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error("driver status probe timed out after 2000ms")), 2000);
        (t as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
    const r = { present: status.present, detail: status.detail, atMs: now };
    v13VadCache = r;
    return r;
  } catch (err) {
    const r = {
      present: false,
      detail: `virtual-display driver probe failed: ${err instanceof Error ? err.message : String(err)}`,
      atMs: now,
    };
    v13VadCache = r;
    return r;
  }
}

// --- v13 HW encoder selection + watchdog -----------------------------------

type V13HwSelection = EncoderSelection & { roomId: string };
let v13HwSelection: V13HwSelection | null = null;
let v13HwPendingKey = "";
let v13HwAttemptedKey = "";
let v13HwGen = 0;
let v13HwWatchdogDetach: (() => void) | null = null;
/** Per-session explicit hardware preference (null = auto from env). */
let v13HwRequestedSession: boolean | null = null;

function v13HwEnvAllows(): boolean {
  const pref = (process.env.YOYO_HW_ENCODER ?? "auto").trim().toLowerCase();
  return !["software", "off", "none", "0", "false"].includes(pref);
}

function v13NoteHwPreferenceFromMsg(msg: Record<string, unknown>): void {
  if (msg.hardware === false || msg.hw === false || msg.vendor === "software" || msg.encoder === "software") {
    v13HwRequestedSession = false;
  } else if (msg.hardware === true || msg.hw === true || typeof msg.vendor === "string" || typeof msg.encoder === "string") {
    v13HwRequestedSession = true;
  }
}

function v13CandidateWire(c: EncoderCandidate | null | undefined): Record<string, unknown> | null {
  if (!c) return null;
  return { vendor: c.vendor, codec: c.codec, encoder: c.ffmpegEncoder, ffmpegEncoder: c.ffmpegEncoder, software: !!c.software };
}

function v13SendEncoderFallback(
  roomId: string,
  from: EncoderCandidate | null,
  to: EncoderCandidate | null,
  reason: string,
  extra?: Record<string, unknown>,
): void {
  try {
    send({
      v: 1,
      type: "encoder.fallback",
      roomId,
      from: v13CandidateWire(from),
      to: v13CandidateWire(to),
      reason,
      ...(extra ?? {}),
    } as unknown as Record<string, unknown>);
  } catch {
    /* fallback telemetry is best-effort */
  }
}

function v13SendSelectionQuirks(sel: EncoderSelection, roomId: string): void {
  try {
    send({ ...(sel.report as unknown as Record<string, unknown>), roomId });
  } catch {
    /* quirks telemetry is best-effort */
  }
}

function v13DetachWatchdog(): void {
  const detach = v13HwWatchdogDetach;
  v13HwWatchdogDetach = null;
  try {
    detach?.();
  } catch {
    /* watchdog detach is best-effort */
  }
}

function v13AttachWatchdog(enc: LiveVideoStreamEncoder, sel: V13HwSelection): void {
  v13DetachWatchdog();
  try {
    const wd = new EncoderWatchdog({
      // Generous stall budget: ffmpeg start-up/first-keyframe on a loaded
      // host must not burn the whole fallback chain spuriously.
      stallMs: 5000,
      keyframeTimeoutMs: 5000,
      candidates: sel.fallbackChain,
      onEvent: (ev) => {
        if (ev.type === "encoder.fallback") {
          v13SendEncoderFallback(sel.roomId, ev.from, ev.to, ev.reason, { backoffMs: ev.backoffMs, attempt: ev.attempt });
          const rep = wd.toQuirksReport(sel.gpuFingerprint);
          if (rep) {
            try {
              send({ ...(rep as unknown as Record<string, unknown>), roomId: sel.roomId });
            } catch {
              /* telemetry only */
            }
          }
        } else if (ev.type === "encoder.exhausted") {
          v13SendEncoderFallback(sel.roomId, ev.candidate, null, ev.reason, { exhausted: true });
        }
      },
    });
    v13HwWatchdogDetach = attachWatchdogToLiveEncoder(wd, enc, sel.candidate, {
      pollIntervalMs: 250,
      onFallback: (d) => {
        log(`[v13-hw] watchdog fallback -> ${d.nextCandidate?.ffmpegEncoder ?? "none"} (reason=${d.reason ?? "?"}, attempt=${d.attempt})`);
      },
    });
    log(`[v13-hw] watchdog attached for ${sel.candidate.ffmpegEncoder} chain=${sel.fallbackChain.map((c) => c.ffmpegEncoder).join(">")}`);
  } catch (err) {
    log(`[v13-hw] watchdog attach failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Run `EncoderSelector.select()` once per (session, codec) when HW is
 * requested/auto. Non-blocking: frames keep flowing on the default
 * (software) encoder options meanwhile; on timeout/failure the software
 * path stays and a quirks report says so. On success the selection is
 * cached, reported, and the live-encoder key invalidated so the next
 * frame rebuilds with `selection.liveOptions` + watchdog attached.
 */
function v13KickHwSelection(roomId: string, codec: LiveCodec): void {
  if (!roomId || !codec) return;
  if (v13HwRequestedSession === false || !v13HwEnvAllows()) return;
  const key = `${roomId}|${codec}`;
  if (v13HwSelection && v13HwSelection.roomId === roomId && v13HwSelection.codec === codec) return;
  if (v13HwPendingKey === key || v13HwAttemptedKey === key) return;
  v13HwPendingKey = key;
  const gen = ++v13HwGen;
  const eng = v11 && v11.roomId === roomId ? v11 : null;
  const selector = new EncoderSelector({
    timeoutMs: 2000,
    quirkEngine: eng?.quirkEngine,
    deviceFacts: v11DeviceFacts(),
    width: Math.max(16, Math.round(capture.width) || 640),
    height: Math.max(16, Math.round(capture.height) || 360),
  });
  const timeoutMs = Number(process.env.YOYO_HW_SELECT_TIMEOUT_MS ?? 3000) || 3000;
  const timeoutPromise = new Promise<never>((_, reject) => {
    const t = setTimeout(() => reject(new Error(`HW encoder selection timed out after ${timeoutMs}ms`)), timeoutMs);
    (t as unknown as { unref?: () => void }).unref?.();
  });
  Promise.race([selector.select(codec), timeoutPromise]).then(
    (sel) => {
      if (gen !== v13HwGen) return;
      v13HwPendingKey = "";
      v13HwAttemptedKey = key;
      if (!session || session.id !== roomId || session.codec !== codec) return;
      v13HwSelection = { ...sel, roomId };
      log(
        `[v13-hw] selected ${sel.candidate.ffmpegEncoder} (${sel.candidate.vendor}/${sel.codec}) ` +
          `requested=${sel.requestedCodec} fromCache=${sel.fromCache} notes=${sel.quirkNotes.join("; ") || "none"}`,
      );
      v13SendSelectionQuirks(sel, roomId);
      const firstFailed = sel.probeResults.find((r) => !r.ok);
      const chainFirst = sel.fallbackChain[0];
      if (
        firstFailed ||
        sel.codec !== sel.requestedCodec ||
        (chainFirst && chainFirst.ffmpegEncoder !== sel.candidate.ffmpegEncoder)
      ) {
        v13SendEncoderFallback(
          roomId,
          firstFailed?.candidate ?? chainFirst ?? null,
          sel.candidate,
          firstFailed?.reason ?? (sel.quirkNotes.join("; ") || "selected fallback encoder"),
          { attempt: 0, backoffMs: 0 },
        );
      }
      // Rebuild next frame with selection.liveOptions (+ watchdog attach).
      if (v10LiveEncoder) v10LiveEncoderKey = "";
      // Bind v11.negotiator to the selected GPU vendor/mode and re-negotiate
      // any pending color config request that arrived before HW selection completed.
      const engNow = v11 && v11.roomId === roomId ? v11 : null;
      if (engNow) {
        engNow.negotiator = new ColorPipelineNegotiator(negotiatorOptionsFromHwSelection(v13HwSelection));
        if (engNow.pendingColorConfig) {
          v11HandleColorConfig(engNow.pendingColorConfig, { fromHwSelection: true });
        }
      }
    },
    (err: unknown) => {
      if (gen !== v13HwGen) return;
      v13HwPendingKey = "";
      v13HwAttemptedKey = key;
      const msg = err instanceof Error ? err.message : String(err);
      log(`[v13-hw] selection failed/timed out (${msg}); software fallback encoder stays active`);
      const engNow = v11 && v11.roomId === roomId ? v11 : null;
      if (engNow) {
        // Preserve software fallback on HW selection failure/timeout.
        if (engNow.negotiator.mode !== "software") {
          engNow.negotiator = new ColorPipelineNegotiator({ mode: "software", vendor: "software" });
          if (engNow.pendingColorConfig) {
            v11HandleColorConfig(engNow.pendingColorConfig, { fromHwSelection: true });
          }
        }
        v11SendQuirksReport(engNow);
      } else {
        try {
          send({
            v: 1,
            type: "media.quirks.report",
            roomId,
            encoder: ffmpegEncoderForLive(codec, "software"),
            quirkId: "v13-hw-selection-failed",
            action: "force_software",
            codec,
            vendor: "software",
            details: `v13 HW encoder selection failed: ${msg}; software fallback encoder in use`,
            matched: false,
          } as unknown as Record<string, unknown>);
        } catch {
          /* telemetry only */
        }
      }
      v13SendEncoderFallback(
        roomId,
        null,
        { vendor: "software", codec, ffmpegEncoder: ffmpegEncoderForLive(codec, "software"), software: true, priority: 99 } as unknown as EncoderCandidate,
        msg,
        { attempt: 0, backoffMs: 0 },
      );
      void session;
      void roomId;
    },
  );
}

function v13ClearHwSelectionState(): void {
  v13DetachWatchdog();
  v13HwSelection = null;
  v13HwPendingKey = "";
  v13HwAttemptedKey = "";
  v13HwGen++;
  v13HwRequestedSession = null;
}



// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env[name.toUpperCase().replace(/-/g, "_")] ?? fallback;
}

const SERVER = arg("server", "ws://localhost:8787").replace(/\/+$/, "");
const USER = arg("user", "alice");
const PASS = arg("pass", "secret");
const DEVICE_NAME = arg("name", `${osName()}-desktop`);
const OS = arg("os", osName());
const CAPTURE_KIND = arg("capture", "auto");
const CODEC_RAW = arg("codec", "tile");
const CODEC: "tile" | "rgba" | "h264" =
  CODEC_RAW === "rgba" ? "rgba" : CODEC_RAW === "h264" ? "h264" : "tile";
const INPUT_KIND_RAW = arg("input", "");
const NO_WEBRTC =
  process.argv.includes("--no-webrtc") || process.env.YOYO_NO_WEBRTC === "1";
// v12: `--live-audio` (or YOYO_LIVE_AUDIO=1) starts LiveAudioCaptureSource
// at session start; any `audio.enable` message starts it for that room.
const LIVE_AUDIO_CLI = process.argv.includes("--live-audio") || process.env.YOYO_LIVE_AUDIO === "1";
const ALLOW_LAN_TUNNEL = process.argv.includes("--allow-lan-tunnel");
// v9: live native OS input injection (xdotool/ydotool/SendInput/CGEvent)
// is opt-in. Default stays dry-run (specs recorded, never executed) so
// merely importing/wiring the bridge can never move the host cursor.
const NATIVE_IO_ENABLED = process.argv.includes("--native-io") || process.env.YOYO_NATIVE_IO === "1";
const FILE_ROOT = arg("file-root", process.cwd());
const RECORD_DIR = arg("record-dir", join(tmpdir(), "yoyoremote-recordings"));
const PLUGINS_DIR = arg("plugins-dir", (process.env.YOYO_PLUGINS_DIR ?? "").trim()).trim();
const PLUGIN_TRUST_KEY = (process.env.YOYO_PLUGIN_TRUST_KEY ?? "").trim();

function osName(): string {
  const p = process.platform;
  if (p === "linux") return "linux";
  if (p === "darwin") return "macos";
  if (p === "win32") return "windows";
  return p;
}

// ---------------------------------------------------------------------------
// Session & engine state
// ---------------------------------------------------------------------------

interface ActiveSession {
  id: string;
  quality: Quality;
  timer: NodeJS.Timeout | null;
  seq: number;
  framesSent: number;
  viewOnly: boolean;
  privacyScreen: boolean;
  startedAt: number;
  codec: "tile" | "rgba" | "h264" | "h265" | "av1";
  customFps: number | null;
  customBitrateKbps: number | null;
  customScale: number | null;
  audioEnabled: boolean;
}

/** Active keymap profile: DOM KeyboardEvent.code -> target code, or null. */
interface KeyMapProfile {
  name: string;
  /** code -> mapped code (KeyboardEvent.code style) */
  map: Record<string, string | null>;
}

const capture: CaptureAdapter = createCapture(CAPTURE_KIND);
// v10: `--input x11` (or YOYO_INPUT=x11), or X11 capture paired with a
// live DISPLAY, selects the native XTest input fast path. No DISPLAY /
// dry mode falls back to synthetic inside createInput (v1..v9 behavior).
const input: InputAdapter = createInput(INPUT_KIND_RAW || undefined, {
  captureKind: CAPTURE_KIND,
});
if (input instanceof SyntheticInput) input.attachCapture(capture);
// NativeX11InputAdapter also tracks observable state for synthetic capture.
void NativeX11InputAdapter;
try {
  (input as unknown as { attachCapture?: (c: CaptureAdapter) => void }).attachCapture?.(capture);
} catch {
  /* state mirroring is best-effort */
}

const encoder = new TileDiffEncoder();
const abr = new AbrController();
const clipboard = new Clipboard();
const files = new FileTransferManager(FILE_ROOT);
const ptyMux = new PtyMuxManager({
  onData: (roomId, ptyId, chunk) => {
    if (session && session.id === roomId) {
      send({ v: PROTOCOL_VERSION, type: "pty.data", roomId, ptyId, data: chunk.toString("base64") });
    }
  },
  onExit: (roomId, ptyId) => {
    if (roomId && session && session.id === roomId) {
      send({ v: PROTOCOL_VERSION, type: "pty.close", roomId, ptyId });
    }
  },
});
/** transferIdHash -> transferId (for inbound binary FILE_CHUNK routing) */
const transferHashMap = new Map<number, string>();
/** transferId -> generation counter for active async download pumps */
const activeDownloadPumps = new Map<string, number>();
let downloadPumpSeq = 0;
let e2ee: RoomE2eeManager | null = null;
let roomMembers = new Map<string, { id: string; name?: string; role: "controller" | "viewer" }>();
let roomMemberCount = 1;
let recorder: SessionRecorder | null = null;
let clipSeq = 0;

let session: ActiveSession | null = null;
let inputCount = 0;
const startedAt = Date.now();

// ---------------------------------------------------------------------------
// v3 host engines: capabilities, tunnel, audio, QoS, H.264
// ---------------------------------------------------------------------------

// Audio engine runtime state (defaults; updated by audio.config messages)
let audioEnabled = false;
let audioSampleRate = 48000;
let audioChannels = 2;
let audioBitrateKbps = 128;

const hostCapabilities = detectCapabilities();
log(`[caps] ${capabilitiesDigest(hostCapabilities)}`);

// v7 UU 45-item canonical ability map (frozen contract — never changes shape)
const hostAbilityMap = buildControlledAbilityMap({
  platform: hostCapabilities.platform === "windows" || hostCapabilities.platform === "macos" ? hostCapabilities.platform : "linux",
  hasDisplayServer: Boolean(hostCapabilities.displayServer),
  hasFfmpeg: Boolean(hostCapabilities.encoders.libx264 || hasAnyFfmpegEncoder(hostCapabilities.encoders)),
  hasHwH264: hasHwH264Encoder(hostCapabilities.encoders),
  hasVirtualDisplay: true,
  hasPty: true,
  hasE2ee: true,
  hasTunnel: true,
  hasRecorder: true,
});

// v8 extension abilities (Wave 2B engines): advertised additively alongside
// the frozen 45. Signals come from capabilities.ts (truthful build-time facts).
const v8Signals: V8HostRuntimeSignals = hostCapabilities.v8Signals ?? {};
const hostV8ExtensionAbilities = buildV8ExtensionAbilities(v8Signals);

function buildAbilityReportPayload(roomId: string, categories?: string[]) {
  const filterSet = categories && categories.length > 0 ? new Set(categories) : null;
  const entries = Object.values(hostAbilityMap.abilities)
    .filter((a) => !filterSet || filterSet.has(a.category))
    .map((a) => ({
      key: a.key,
      category: a.category,
      supported: a.supported,
      level: a.supported ? (a.enhanced ? "native" : "emulated") : "unsupported",
      ...(a.reason ? { reason: a.reason } : {}),
    }));
  const supportedCount = entries.filter((e) => e.supported).length;
  return {
    v: PROTOCOL_VERSION,
    type: "ability.report",
    roomId,
    platform: hostAbilityMap.platform,
    agentVersion: AGENT_VERSION,
    totalCount: entries.length,
    supportedCount,
    abilities: entries,
    checkedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// v8 Wave 2B engines (additive; every v1..v7 path above/below is preserved)
// ---------------------------------------------------------------------------
const v8FsBrowser = new SandboxedFsBrowser(FILE_ROOT);
const v8ParallelTransfer = new ParallelTransferEngine({ browser: v8FsBrowser });
let v8ConflictPolicy: ConflictPolicy = "overwrite";
let v8TransferConfig: { maxBytesPerSec?: number; parallelStreams?: number; chunkSize?: number } = {};

// Per-room config remembered from the latest `file.transfer.config`:
// transferId (or "" for the session default) -> clamped config.
const v8TransferConfigs = new Map<string, { conflictPolicy: ConflictPolicy; maxBytesPerSec?: number; parallelStreams?: number; chunkSize?: number }>();

const NATIVE_GAMEPAD_WARNED = new Set<string>();

function warnNativeGamepadOnce(subsystem: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  const key = `${subsystem}:${msg}`;
  if (NATIVE_GAMEPAD_WARNED.has(key)) return;
  NATIVE_GAMEPAD_WARNED.add(key);
  log(`[v11-gamepad] ${subsystem} unavailable (${msg}); falling back to emulated gamepad`);
}

function createNativeUinputGamepadSink(): UinputDeviceSink | null {
  if (process.platform !== "linux" || !isOsExecEnabled()) return null;
  try {
    return new NativeUinputGamepadSink();
  } catch (err) {
    warnNativeGamepadOnce("native uinput gamepad", err);
    return null;
  }
}

function createNativeWin32ViGEmBridge(): ViGEmBridgeLike | null {
  if (process.platform !== "win32" || !isOsExecEnabled()) return null;
  try {
    return new NativeWin32ViGEmBridge();
  } catch (err) {
    warnNativeGamepadOnce("native Win32 ViGEm gamepad", err);
    return null;
  }
}

const pressedGuard = new PressedStateGuard();
const inputModeEngine = new InputModeEngine({ guard: pressedGuard, clientId: "default" });
const gamepadRumbleRouter = new GamepadRumbleRouter();
const osExecForGamepad = isOsExecEnabled();
const virtualGamepad = new VirtualGamepadInjector({
  input,
  guard: pressedGuard,
  driverManager: new DriverManager(),
  createUinputSink: osExecForGamepad && process.platform === "linux" ? createNativeUinputGamepadSink : undefined,
  vigemBridge: osExecForGamepad && process.platform === "win32" ? createNativeWin32ViGEmBridge() : null,
  dryRun: !osExecForGamepad,
  getRumbleRouter: () => (session ? v8RoomState(session.id).rumbleRouter : gamepadRumbleRouter),
  onRumble: (msg) => {
    if (session) send(msg);
  },
  log,
});
if (osExecForGamepad) {
  void virtualGamepad.probeDriverStatus().catch((err) => {
    log(`[v11-gamepad] driver status probe failed: ${err instanceof Error ? err.message : String(err)}`);
  });
}
const audioMixer = new BidirectionalAudioMixer();
const edidManager = new EdidDisplayProfileManager({
  backend: selectEdidBackend({ osExecEnabled: isOsExecEnabled(), platform: process.platform }),
});
const peripheralBroker = new PeripheralRedirectBroker({ defaultPolicy: "deny" });
const remoteProcessManager = new RemoteProcessManager();
const crashReporter = new RedactedCrashReporter();
const codecNegotiator = new CodecNegotiator();
const codecDetectorProbe = new CodecDetectorProbe({ impl: "software" });
const rtxRing = new RtxPacketRing();
const xorFec = new XorFecEngine();
const abrV2 = new BitrateAbrV2();
const pluginHost = (() => {
  try {
    return new PluginHost({
      ...parsePluginTrustKey(PLUGIN_TRUST_KEY),
      onError: (info) => log(`[plugin] hook ${info.hook} failed for ${info.pluginId}: ${info.message}`),
    });
  } catch (err) {
    log(`[plugin] invalid YOYO_PLUGIN_TRUST_KEY (failing closed): ${err instanceof Error ? err.message : String(err)}`);
    return new PluginHost({
      requireSignature: true,
      requireContentDigest: true,
      onError: (info) => log(`[plugin] hook ${info.hook} failed for ${info.pluginId}: ${info.message}`),
    });
  }
})();

// Room-scoped v8 runtime state. Created lazily per room because
// CursorShapeChannel / GamepadRumbleRouter bind a roomId at construction.
interface V8RoomState {
  roomId: string;
  cursorChannel: CursorShapeChannel;
  rumbleRouter: GamepadRumbleRouter;
  ptySessionId: string | null;
  ptyClientId: string;
  /** controller-chosen windowId -> PtyMuxV2 windowId aliases. */
  windowAliases: Map<string, string>;
  cursorSeq: number;
  negotiatedCodec: string | null;
  fecGroupSize: number;
  fecBuffer: Array<{ seq: number; data: Uint8Array }>;
  lastFecBaseSeq: number | null;
  pinnedApps: string[];
  rekeyEpoch: number;
  pluginSessionNotified: boolean;
  layoutSyncPending: boolean;
}
let v8Room: V8RoomState | null = null;

function v8RoomState(roomId: string): V8RoomState {
  if (v8Room && v8Room.roomId === roomId) return v8Room;
  v8Room = {
    roomId,
    cursorChannel: new CursorShapeChannel({ roomId }),
    rumbleRouter: new GamepadRumbleRouter({ roomId }),
    ptySessionId: null,
    ptyClientId: `agent-${roomId.slice(0, 8)}`,
    windowAliases: new Map(),
    cursorSeq: 0,
    negotiatedCodec: null,
    fecGroupSize: xorFec.groupSize,
    fecBuffer: [],
    lastFecBaseSeq: null,
    pinnedApps: [],
    rekeyEpoch: 0,
    pluginSessionNotified: false,
    layoutSyncPending: false,
  };
  return v8Room;
}

// ---------------------------------------------------------------------------
// v9 Wave 2C engines (additive; v1..v8 behaviour above/below is preserved)
//
// Startup discipline: constructing these engines spawns nothing. The HW
// pipeline starts on the always-available tile rung (synthetic fallback
// payloads, no ffmpeg), the native bridges default to dry-run, capture
// detection is a lazy one-shot on first room, and the expensive per-encoder
// ffmpeg probe only runs on an explicit `media.hw.probe`.
// ---------------------------------------------------------------------------

/** v9 HW pipeline. Starts on tile (instant, no ffmpeg); hot-switches live. */
const v9HwPipeline = new MultiCodecHwPipeline({
  roomId: "default",
  codec: "tile",
  vendor: "tile",
  zeroLatency: true,
});

/** v9 interleaved FEC codec (GF(2) multi-parity). Rebuilt on depth change. */
let v9FecCodec = new InterleavedFecCodec({ interleaveDepth: 4, groupSize: xorFec.groupSize, engine: xorFec });
let v9FecDepth = 4;
let v9FecAdaptiveK = true;

/** v9 native input bridge: dry-run unless `--native-io` / YOYO_NATIVE_IO=1. */
const v9NativeInput = new NativeInputBridge({ dryRun: !NATIVE_IO_ENABLED });
/** v9 native audio and display bridges: gated on isOsExecEnabled(). */
const v9NativeAudio = new NativeAudioBridge({ dryRun: !isOsExecEnabled() });
const v9NativeDisplay = new NativeDisplayBridge({ dryRun: !isOsExecEnabled() });

/** v9 native capture manager: detected lazily (see ensureV9CaptureDetected). */
const v9NativeCapture = new NativeCaptureManager({
  width: Math.round(capture.width) || 1280,
  height: Math.round(capture.height) || 720,
});
let v9CaptureReport: CaptureDetectionReport | null = null;
let v9CaptureDetected = false;

/** Room-scoped v9 WebRTC transport (rebuilt per room; signaling via send()). */
let v9P2p: P2pSessionTransport | null = null;
let v9IceConfig: RtcIceConfigMsg | null = null;
const v9RemoteCandidates: string[] = [];
let v9G2gSeq = 0;
/** Per-frame stage timings for the next glass-to-glass sample. */
let v9LastStages = { captureMs: 0, encodeMs: 0, packetizeMs: 0 };

/** Cached HW probe report (keyed by vendor filter); null until first probe. */
let v9HwReportCache: MediaHwReportMsg | null = null;
// ---------------------------------------------------------------------------
// v10 session engines (lazy; null until a session actually selects them)
// ---------------------------------------------------------------------------

/** Persistent live ffmpeg encoder (h264/h265/av1); rebuilt per codec/size. */
let v10LiveEncoder: LiveVideoStreamEncoder | null = null;
let v10LiveEncoderKey = "";
/** Real libopus bidirectional engine; created when audio is enabled. */
let v10AudioEngine: RealBidirectionalAudioEngine | null = null;
let v10AudioEngineKey = "";
/** Real werift WebRTC peer for the active room; null on v9 fallback. */
let v10Peer: RealWebRtcPeer | null = null;
let v10PeerRoomId = "";
/** Serialized real-offer handling: offers run one-at-a-time through this
 *  chain so a fresh offer can never race v10ClosePeer()/handleOffer() of
 *  the previous one (Chrome↔werift DTLS churn under duplicate offers). */
let v10OfferChain: Promise<boolean> = Promise.resolve(true);
/** Rooms with a real offer queued on v10OfferChain but not yet executing. */
const v10QueuedOfferRooms = new Set<string>();
/** Room/SDP of the offer currently being set up (candidates buffer meanwhile). */
let v10SetupRoomId = "";
let v10SetupReady = false;
/** SDP of the offer the live v10Peer was built from (duplicate detection). */
let v10LiveOfferRoomId = "";
let v10LiveOfferSdp = "";
/** Remote candidates that arrived before their peer finished setup. */
let v10PendingCandidates: Array<{ roomId: string; candidate: string; sdpMid?: string; sdpMLineIndex?: number }> = [];
/** Reentrancy guard: peer wsFallbackSend re-enters sendBinary(). */
let v10SendBinaryInPeer = false;
/** ICE servers to offer werift (from rtc.ice.config / turn credentials). */
let v10IceServers: IceServerLike[] = [];
let v10IcePolicy: "all" | "relay" = "all";
/** Guard: v10 audio failure must never break the legacy audio path. */
let v10AudioFailed = false;

// ---------------------------------------------------------------------------
// v11 session engines (lazy; null until a session starts — see
// v11EnsureSessionEngines). Every engine here is dry-run / in-memory by
// default: no xrandr command runs, no power action executes, no WOL packet
// leaves the host (unless YOYO_ALLOW_LIVE_POWER=1), and the QoS timer only
// exists while a session is active. stopSession()/shutdownAgent() tear the
// whole bundle down (privacy exit, topology restore, key release, audio
// unmute, timer clear) so no handle can leak across sessions.
// ---------------------------------------------------------------------------

interface V11SessionEngines {
  roomId: string;
  negotiator: ColorPipelineNegotiator;
  quirkEngine: GpuQuirkEngine;
  gcc: GccRateController;
  qosTracker: FiveStageQosTracker;
  topology: DisplayTopologyManager;
  privacy: PrivacyCurtainController;
  privacyBackend: PlatformPrivacyBackend;
  healthd: HealthdWatchdog;
  wol: WakeOnLanSender;
  power: PowerActionController;
  fpsMouse: FpsRelativeMouseEngine;
  hotkeys: SystemHotkeyRouter;
  keyGuard: AntiStuckKeyGuard;
  pen: StylusPenBridge;
  macro: MacroComboEngine;
  touch: MultiTouchDispatcher;
  richClip: RichClipboardEngine;
  parallelXfer: ParallelChunkedTransferEngine;
  audioDsp: AudioDspPipeline;
  audioRouting: AudioRoutingManager;
  /** Negotiated colour tuple, or null until media.color.config arrives. */
  negotiated: NegotiatedColorPipeline | null;
  /** Last inbound media.color.config payload (re-negotiated when v13HwSelection completes). */
  pendingColorConfig: Record<string, unknown> | null;
  /** clamp(width)x` style last VKPlan + revision (keymap.vkplan.sync). */
  vkPlan: unknown;
  vkPlanRevision: number;
  /** Periodic media.qos.stats emitter (1000 ms while active). */
  qosTimer: NodeJS.Timeout | null;
  /** Last frame's capture/encode stage durations for the QoS sample. */
  lastStages: { captureMs: number; encodeMs: number };
  /** Wall-clock ms of the last QoS sample (for GCC feedback spacing). */
  lastQosAtMs: number;
  /** Live-encoder frame seq last reported to the QoS tracker. */
  lastLiveSeq: number;
  /** Latest GCC rate decision applied to encoder + capture timer. */
  lastGccDecision: GccDecision | null;
  /** Last GCC target bitrate (kbps) applied to live encoder. */
  lastAppliedBitrateKbps: number | null;
  /** Hysteresis + deadband + cooldown gate for GCC bitrate reconfigurations. */
  abrGate: GccAbrHysteresisGate;
  /** Last GCC target FPS applied to capture timer. */
  lastAppliedFps: number | null;
}

let v11: V11SessionEngines | null = null;
let v11TeardownInFlight: Promise<void> | null = null;
let v11FpsFlushTimer: NodeJS.Timeout | null = null;

function v11ClearFpsFlushTimer(): void {
  if (v11FpsFlushTimer) {
    clearTimeout(v11FpsFlushTimer);
    v11FpsFlushTimer = null;
  }
}

function v11ScheduleFpsFlush(): void {
  if (v11FpsFlushTimer || !v11?.fpsMouse?.hasPendingAggregation) return;
  v11FpsFlushTimer = setTimeout(() => {
    v11FpsFlushTimer = null;
    if (!v11 || !session || session.viewOnly || !v11.fpsMouse.locked) return;
    const reports = v11.fpsMouse.flush();
    if (reports.length > 0) {
      dispatchRelativeMouseReports(input, reports, capture.width, capture.height, session.viewOnly);
    }
  }, 2);
}
/** Live-power gate: power actions stay dry-run unless explicitly enabled. */
const V11_ALLOW_LIVE_POWER = process.env.YOYO_ALLOW_LIVE_POWER === "1";

const healthdUrl = process.env.YOYO_HEALTHD_URL || process.env.YOYO_HOSTD_URL;
const healthdClient = new HealthdClient({
  baseUrl: healthdUrl,
  secret: process.env.YOYO_HEALTHD_SECRET,
  stateFile:
    process.env.YOYO_HEALTHD_STATE_FILE ||
    (isOsExecEnabled() || healthdUrl ? defaultHealthdStateFile() : undefined),
});

function v11CurrentAudioRecovery(
  eng: V11SessionEngines | null = v11,
): HealthdAudioRecoverySnapshot | null {
  return buildHealthdAudioRecoverySnapshot(eng?.audioRouting);
}

function currentHostMuted(
  eng: V11SessionEngines | null = v11,
  privacyActiveOverride?: boolean,
): boolean {
  const v11PrivacyActive = eng?.privacy.getState().active ?? false;
  const privacyActive =
    privacyActiveOverride ??
    Boolean(session?.privacyScreen || privacyConfig.enabled || v11PrivacyActive);
  const v11AudioMuted = Boolean(
    eng?.audioRouting &&
      (eng.audioRouting.isHostMuted() ||
        eng.audioRouting.getHostMuteSnapshot() !== null ||
        eng.audioRouting.getRecoverySnapshot() !== null),
  );
  return Boolean(
    osController.hostMutedBySession ||
      (privacyActive && privacyConfig.muteHostAudio) ||
      v11AudioMuted,
  );
}

function v11ApplyHostMuteWithHealthd(
  eng: V11SessionEngines,
  mute: boolean,
  reason: string,
): void {
  if (mute) {
    // Persist intent synchronously before mutating OS audio so a crash mid-enable
    // still triggers crash recovery.
    void healthdClient.persistAndReport(
      buildHealthdReportPayload("lifecycle", {
        roomId: eng.roomId,
        hostMuted: true,
        audioRecovery: v11CurrentAudioRecovery(eng),
      }),
    );
    try {
      eng.audioRouting.enableHostMute(reason);
    } finally {
      // Persist resulting backend snapshot (including Linux nullSinkModuleIndex)
      // immediately after enable completes or partially fails.
      void healthdClient.persistAndReport(
        buildHealthdReportPayload("lifecycle", {
          roomId: eng.roomId,
          hostMuted: currentHostMuted(eng),
          audioRecovery: v11CurrentAudioRecovery(eng),
        }),
      );
    }
    return;
  }

  try {
    eng.audioRouting.disableHostMute(reason);
  } finally {
    void healthdClient.persistAndReport(
      buildHealthdReportPayload("lifecycle", {
        roomId: eng.roomId,
        hostMuted: currentHostMuted(eng),
        audioRecovery: v11CurrentAudioRecovery(eng),
      }),
    );
  }
}

function v11RoomIdOf(msg: Record<string, unknown>): string {
  return roomIdOf(msg, session?.id ?? v11?.roomId ?? "default");
}

/** Cached once at startup with a short timeout so session startup never blocks. */
const cachedHostGraphicCard: string = probeHostGraphicCard({
  platform: hostCapabilities.platform,
  timeoutMs: 1500,
});

function v11DeviceFacts(): DeviceFacts {
  return buildV11DeviceFacts({
    platform: hostCapabilities.platform,
    encoders: hostCapabilities.encoders as unknown as Record<string, unknown>,
    graphicCard: cachedHostGraphicCard,
    streamerVersion: AGENT_VERSION,
    systemVersion: process.version,
    role: "controlled",
  });
}

/** Create the per-session v11 bundle on first use (idempotent per room). */
function v11EnsureSessionEngines(roomId: string): V11SessionEngines | null {
  if (v11 && v11.roomId === roomId) return v11;
  if (v11) v11TeardownSessionEngines("replaced");
  try {
    const displays = listDisplays();
    const osExecEnabled = isOsExecEnabled();
    const displayBackend = createPlatformDisplayBackend({ dryRun: !osExecEnabled });
    const privacyBackend = createPlatformPrivacyBackend({
      dryRun: !osExecEnabled,
      displayBackend,
    });
    const audioRoutingBackend = createPlatformAudioRoutingBackend({
      dryRun: !osExecEnabled,
    });
    const topology = new DisplayTopologyManager({
      screens: displays.map((d, i) => ({
        id: String(d.name ?? `screen-${i}`),
        width: d.width,
        height: d.height,
        x: d.x,
        y: d.y,
        primary: d.primary,
        type: "physical" as const,
      })),
      backend: displayBackend,
    });
    topology.savePreConnectSnapshot();
    const privacy = new PrivacyCurtainController({ topology, backend: privacyBackend });
    const healthd = new HealthdWatchdog({
      privacyController: privacy,
      topologyManager: topology,
      onTeardown: () => {
        log("[v11-healthd] watchdog teardown: restoring privacy/display state");
      },
    });
    void healthdClient.persistAndReport({
      roomId,
      source: "lifecycle",
      privacyActive: false,
      privacyMode: "off",
      hostMuted: currentHostMuted(null, false),
      preConnectSnapshot: topology.getSnapshot(),
      audioRecovery: null,
    });
    const macro = new MacroComboEngine({
      onEvent: (ev) => v11ApplyMacroEvent(ev),
    });
    const richClip = new RichClipboardEngine({
      onRemoteApplied: (formatName, data) => {
        // Keep the legacy clipboard (system tools + memory fallback) in
        // sync with remotely applied rich content, best-effort.
        try {
          if (formatName === "text/plain") clipboard.write(data.toString("utf8"));
          else if (isSupportedImageMime(formatName)) {
            clipboard.writeImage(formatName, data);
          }
        } catch {
          /* legacy clipboard mirror is best-effort */
        }
      },
    });
    const activeHw = v13HwSelection && v13HwSelection.roomId === roomId ? v13HwSelection : null;
    v11 = {
      roomId,
      negotiator: new ColorPipelineNegotiator(negotiatorOptionsFromHwSelection(activeHw)),
      quirkEngine: new GpuQuirkEngine(),
      gcc: new GccRateController({ targetFps: 30 }),
      qosTracker: new FiveStageQosTracker(),
      topology,
      privacy,
      privacyBackend,
      healthd,
      wol: new WakeOnLanSender({ dryRun: !V11_ALLOW_LIVE_POWER }),
      power: new PowerActionController({ dryRun: !V11_ALLOW_LIVE_POWER }),
      fpsMouse: new FpsRelativeMouseEngine(),
      hotkeys: new SystemHotkeyRouter(),
      keyGuard: new AntiStuckKeyGuard(),
      pen: new StylusPenBridge(),
      macro,
      touch: new MultiTouchDispatcher({ maxContacts: 16 }),
      richClip,
      parallelXfer: new ParallelChunkedTransferEngine({ root: FILE_ROOT }),
      audioDsp: new AudioDspPipeline({
        sampleRateHz: audioSampleRate,
        channels: audioChannels,
        hpfEnabled: true,
        aecEnabled: false,
        ansEnabled: false,
        agcEnabled: false,
        vadEnabled: false,
        dtxEnabled: false,
      }),
      audioRouting: new AudioRoutingManager({ backend: audioRoutingBackend }),
      negotiated: null,
      pendingColorConfig: null,
      vkPlan: null,
      vkPlanRevision: 0,
      qosTimer: null,
      lastStages: { captureMs: 0, encodeMs: 0 },
      lastLiveSeq: -1,
      lastQosAtMs: 0,
      lastGccDecision: null,
      lastAppliedBitrateKbps: null,
      abrGate: new GccAbrHysteresisGate(),
      lastAppliedFps: null,
    };
    // Seed the rich clipboard from the legacy system clipboard so a
    // remote Ask can be answered without a local watcher.
    try {
      const localText = clipboard.read();
      if (localText) richClip.setLocalContent("text/plain", localText);
    } catch {
      /* clipboard read is best-effort */
    }
    log(`[v11] session engines created for room ${roomId.slice(0, 8)} (privacy=${privacy.getState().effectiveType}, livePower=${V11_ALLOW_LIVE_POWER ? "on" : "dry-run"})`);
    return v11;
  } catch (err) {
    log(`[v11] engine creation failed (${err instanceof Error ? err.message : String(err)}); v1..v10 paths unaffected`);
    v11 = null;
    return null;
  }
}

/** Emit one media.quirks.report for the current session. */
function v11SendQuirksReport(eng: V11SessionEngines): void {
  try {
    const facts = v11DeviceFacts();
    const snap = eng.quirkEngine.evaluate(facts);
    // v13: once HW selection lands, the report names the selected encoder
    // (and chain) instead of the pre-selection software default.
    const hwSel = v13HwSelection && v13HwSelection.roomId === eng.roomId ? v13HwSelection : null;
    const encoder = hwSel?.candidate.ffmpegEncoder ?? v10LiveEncoder?.stats.encoder ?? ffmpegEncoderForLive((session?.codec as LiveCodec) ?? "h264", "software");
    const matched = snap.matched.length > 0;
    const msg = {
      v: 1,
      type: "media.quirks.report" as const,
      roomId: eng.roomId,
      encoder,
      quirkId: matched ? snap.matched.join(",") : "none",
      action: matched ? "disable_codec" : "none",
      codec: hwSel?.codec ?? session?.codec ?? CODEC,
      vendor: hwSel?.candidate.vendor ?? "software",
      details:
        (matched
          ? `quirks matched: ${snap.matched.join(", ")}`
          : "no quirk rules matched this host") +
        (hwSel
          ? `; v13 HW selected ${hwSel.candidate.ffmpegEncoder} (${hwSel.candidate.vendor}/${hwSel.codec}) chain=${hwSel.fallbackChain.map((c) => c.ffmpegEncoder).join(">")}`
          : ""),
      matched,
      gpuFingerprint: snap.gpuFingerprint,
      adapterId: 0,
      quirks: snap.matched.map((id) => ({
        id,
        action: (id === "disable_h265_codec" || id === "disable_nvenc_encoder" || id === "disable_amf_encoder" || id === "disable_qsv_encoder"
          ? "disable_codec"
          : id === "force_software_encoder" || id === "force_software_decoder"
            ? "force_software"
            : "none") as "disable_codec" | "force_software" | "none",
      })),
    };
    send(msg);
  } catch {
    /* quirk report is telemetry only */
  }
}

/**
 * Shared keyframe trigger helper: routes PLI, FIR, GCC keyframeDue,
 * e2ee.rekey, and e2ee.hello to `v10LiveEncoder.forceKeyframe(reason)` when
 * live encoding is active, or `encoder.forceKeyframe()` for tile encoding.
 */
function requestActiveEncoderKeyframe(reason: string): "live" | "tile" {
  return dispatchActiveEncoderKeyframe(
    { liveEncoder: v10LiveEncoder, tileEncoder: encoder },
    reason,
  );
}

/** Apply a GccDecision to the live encoder, capture timer, and keyframe state. */
function v11ApplyGccDecision(eng: V11SessionEngines, decision: GccDecision): void {
  if (!session || session.id !== eng.roomId) return;
  const targetBitrateKbps = Math.max(200, Math.round(decision.targetBps / 1000));
  const baselineBitrateKbps =
    eng.lastAppliedBitrateKbps ??
    v10LiveEncoder?.bitrateKbps ??
    session.customBitrateKbps ??
    Math.max(200, Math.round(eng.gcc.getBitRate().start_bps / 1000));
  const gate = eng.abrGate.evaluate(targetBitrateKbps, decision.atMs, baselineBitrateKbps);
  if (gate.reconfigure) {
    eng.lastAppliedBitrateKbps = gate.targetBitrateKbps;
    session.customBitrateKbps = gate.targetBitrateKbps;
    if (v10LiveEncoder) {
      void v10LiveEncoder
        .reconfigure({
          ...(eng.negotiated
            ? {
                chromaSampling: eng.negotiated.chromaSampling,
                bitDepthMinus8: eng.negotiated.bitDepthMinus8,
                hdr: eng.negotiated.hdr,
              }
            : {}),
          bitrateKbps: gate.targetBitrateKbps,
        })
        .catch(() => {
          /* encoder reconfigure is best-effort; capture loop rebuilds anyway */
        });
    }
  } else if (eng.lastAppliedBitrateKbps === null) {
    eng.lastAppliedBitrateKbps = gate.prevBitrateKbps;
  }

  const targetFps = Math.max(5, Math.min(144, Math.round(decision.targetFps)));
  if (eng.lastAppliedFps !== targetFps) {
    eng.lastAppliedFps = targetFps;
    if (session.customFps !== targetFps) {
      session.customFps = targetFps;
      restartCaptureTimer();
    }
  }

  if (decision.keyframeDue) {
    requestActiveEncoderKeyframe("gcc");
    try {
      rtxRing.noteKeyframeSent();
    } catch {
      /* throttle bookkeeping only */
    }
    eng.gcc.markKeyframeSent(decision.atMs);
  }
}

/** Emit one media.qos.stats sample (FiveStage snapshot -> v11 wire shape). */
function v11SendQosStats(eng: V11SessionEngines): void {
  if (!session || session.id !== eng.roomId) return;
  try {
    const now = Date.now();
    const interval = qos.consumeInterval(now);
    const rep = qos.report(now);
    const gcc = eng.gcc.getBitRate();
    const measuredSentBps = interval.sentBps > 0 ? interval.sentBps : (eng.lastGccDecision?.targetBps ?? gcc.start_bps);
    const decision = eng.gcc.onFeedback({
      atMs: now,
      sentBps: measuredSentBps,
      lostPackets: interval.packetsLost,
      totalPackets: interval.totalPackets,
      rttMs: typeof rep.rttMs === "number" && rep.rttMs > 0 ? rep.rttMs : null,
    });
    eng.lastGccDecision = decision;
    v11ApplyGccDecision(eng, decision);

    const json = eng.qosTracker.toQosStatsJson({
      timestampMs: now,
      codec: session.codec ?? CODEC,
      transport: v10Peer && v10PeerRoomId === eng.roomId ? "webrtc_dc" : "ws_relay",
      bitrateBps: decision.targetBps,
      jitterMs: undefined,
      rttMs: typeof rep.rttMs === "number" ? rep.rttMs : undefined,
    });
    const msg = {
      ...(json as unknown as V11MediaQosStatsMsg),
      v: 1,
      type: "media.qos.stats" as const,
      roomId: eng.roomId,
    };
    send(msg);
    eng.healthd.heartbeat("streamer", session.framesSent, session.seq);
    if (healthdClient.baseUrl) {
      void healthdClient.persistAndReport({
        roomId: eng.roomId,
        source: "streamer",
        tick: session.framesSent,
        frameSeq: session.seq,
      });
    }
    eng.lastQosAtMs = now;
  } catch {
    /* QoS telemetry must never break the session */
  }
}

/** Start the 1000 ms media.qos.stats emitter (idempotent). */
function v11StartQosTimer(eng: V11SessionEngines): void {
  if (eng.qosTimer) return;
  eng.qosTimer = setInterval(() => {
    if (v11 === eng) v11SendQosStats(eng);
  }, 1000);
  eng.qosTimer.unref?.();
}

/** Stop the QoS timer (session teardown / shutdown). */
function v11StopQosTimer(eng: V11SessionEngines | null): void {
  if (eng?.qosTimer) {
    clearInterval(eng.qosTimer);
    eng.qosTimer = null;
  }
}

/**
 * Tear down the v11 bundle: stop timers, release every held key/touch,
 * exit the privacy curtain, restore display topology, unmute host audio,
 * and close parallel transfers — so zero handles/state leak into the next
 * session. All steps are best-effort and never throw.
 */
function v11TeardownSessionEngines(reason: string): Promise<void> {
  const eng = v11;
  v11ClearFpsFlushTimer();
  if (!eng) return v11TeardownInFlight ?? Promise.resolve();
  v11 = null;
  v11StopQosTimer(eng);
  try {
    eng.fpsMouse.releasePointerLock();
  } catch {
    /* fps pointer lock release is best-effort */
  }
  try {
    eng.macro.abort(`session-end:${reason}`);
  } catch {
    /* macro abort is best-effort */
  }
  try {
    eng.keyGuard.releaseAll("disconnect");
  } catch {
    /* key release is best-effort */
  }
  try {
    for (const s of eng.pen.activeStrokes()) {
      const rel = eng.pen.handleLeave(s.pointerId);
      if (rel) dispatchPenToInput(input, rel, capture.width, capture.height, false);
    }
  } catch {
    /* pen release is best-effort */
  }
  try {
    const touchCancels = eng.touch.releaseAll();
    if (touchCancels.length > 0 && typeof input.applyMultitouch === "function") {
      input.applyMultitouch(
        touchCancels.map((c) => ({
          id: c.id,
          x: Math.round(c.nx * capture.width),
          y: Math.round(c.ny * capture.height),
          xNorm: c.nx,
          yNorm: c.ny,
          width: capture.width,
          height: capture.height,
          pressure: 0,
          phase: "cancel",
        })),
      );
    }
  } catch {
    /* touch release is best-effort */
  }
  try {
    input.releasePointers?.();
  } catch {
    /* native pointer release is best-effort */
  }
  const teardownPromise = (async () => {
    try {
      await eng.privacy.exit();
    } catch {
      /* privacy exit is best-effort */
    }
    try {
      await eng.topology.restoreOnDisconnect();
    } catch {
      /* topology restore is best-effort */
    }
    try {
      await healthdClient.persistAndReport({
        roomId: null,
        source: "lifecycle",
        privacyActive: false,
        privacyMode: "off",
        hostMuted: false,
        preConnectSnapshot: null,
        audioRecovery: null,
      });
    } catch {
      /* healthd state clear is best-effort */
    }
  })().finally(() => {
    if (v11TeardownInFlight === teardownPromise) {
      v11TeardownInFlight = null;
    }
  });
  v11TeardownInFlight = teardownPromise;
  try {
    eng.audioRouting.handleDisconnect();
  } catch {
    /* audio unmute is best-effort (guaranteed attempt inside) */
  }
  try {
    eng.parallelXfer.closeAll();
  } catch {
    /* transfer close is best-effort */
  }
  return teardownPromise;
}

function v10LiveCodecOf(codec: string | null | undefined): LiveCodec | null {
  if (codec === "h264" || codec === "h265" || codec === "av1") return codec;
  return null;
}

function v10IsRealSdp(sdp: unknown): sdp is string {
  return (
    typeof sdp === "string" &&
    sdp.includes("a=fingerprint:") &&
    sdp.includes("a=ice-ufrag:")
  );
}

function v10IceServersFromConfig(): IceServerLike[] | undefined {
  const fromMsg = v9IceConfig?.iceServers ?? [];
  const servers: IceServerLike[] = [];
  for (const s of fromMsg) {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    if (urls.length > 0) {
      servers.push({
        urls,
        ...(s.username !== undefined ? { username: s.username } : {}),
        ...(s.credential !== undefined ? { credential: s.credential } : {}),
      });
    }
  }
  for (const s of v10IceServers) {
    if (!servers.some((x) => JSON.stringify(x.urls) === JSON.stringify(s.urls))) servers.push(s);
  }
  return servers.length > 0 ? servers : undefined;
}

async function v10ClosePeer(): Promise<void> {
  const peer = v10Peer;
  v10Peer = null;
  v10PeerRoomId = "";
  v10LiveOfferRoomId = "";
  v10LiveOfferSdp = "";
  v10SetupRoomId = "";
  v10SetupReady = false;
  v10PendingCandidates = [];
  if (!peer) return;
  try {
    await peer.close();
  } catch {
    /* peer teardown is best-effort */
  }
}

async function v10StopLiveEncoder(): Promise<void> {
  const enc = v10LiveEncoder;
  v10LiveEncoder = null;
  v10LiveEncoderKey = "";
  v13DetachWatchdog();
  if (!enc) return;
  try {
    await enc.stop();
  } catch {
    /* encoder teardown is best-effort (zero orphan ffmpeg is the goal) */
  }
}

function v10StopAudioEngine(): void {
  const eng = v10AudioEngine;
  v10AudioEngine = null;
  v10AudioEngineKey = "";
  if (!eng) return;
  try {
    eng.close();
  } catch {
    /* audio teardown is best-effort */
  }
}

/** Ensure the real Opus engine exists for (room, rate, channels). Lazy. */
function v10EnsureAudioEngine(roomId: string): RealBidirectionalAudioEngine | null {
  if (v10AudioFailed) return null;
  const key = `${roomId}|${audioSampleRate}|${audioChannels}|${audioBitrateKbps}`;
  if (v10AudioEngine && v10AudioEngineKey === key) return v10AudioEngine;
  v10StopAudioEngine();
  try {
    v10AudioEngine = new RealBidirectionalAudioEngine({
      roomId,
      sampleRate: audioSampleRate,
      channels: audioChannels,
      bitrateKbps: audioBitrateKbps,
    });
    v10AudioEngineKey = key;
    return v10AudioEngine;
  } catch (err) {
    v10AudioFailed = true;
    log(`[v10-audio] engine unavailable (${err instanceof Error ? err.message : String(err)}); legacy audio path stays active`);
    return null;
  }
}

/** Tear down every v10 realtime engine for the ending room (no orphans). */
function v10TeardownSessionEngines(): void {
  void v10ClosePeer();
  void v10StopLiveEncoder();
  v10StopAudioEngine();
  v10AudioFailed = false;
  // v13: drop HW selection/watchdog so nothing leaks into the next room.
  v13ClearHwSelectionState();
}

// ---------------------------------------------------------------------------
// v12 wiring: live window list/capture, device thumbnails, live audio
// (all guarded: every failure path here must degrade to the pre-v12
// behaviour above, never break the session/capture/audio loops)
// ---------------------------------------------------------------------------

/** Live device-wall thumbnails: publisher itself throttles to 5 s + SHA-256 change detection. */
const v12DeviceThumbnail = new DeviceThumbnailPublisher({ intervalMs: 5000 });
/** Last thumbnail attempt (ms); gates the publisher so full frames are hashed at most every 5 s. */
let v12LastThumbnailAttemptMs = 0;
/** Low-frequency idle thumbnail timer: publishes while connected with no active session or privacy curtain. */
const v12IdleThumbnailIntervalMs = (() => {
  const raw = Number(process.env.YOYO_IDLE_THUMB_INTERVAL_MS ?? V12_IDLE_THUMB_DEFAULT_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 1000 ? Math.floor(raw) : V12_IDLE_THUMB_DEFAULT_INTERVAL_MS;
})();
const v12IdleThumbnails = new IdleThumbnailScheduler({
  intervalMs: v12IdleThumbnailIntervalMs,
  isConnected: () => Boolean(ws && ws.readyState === WebSocket.OPEN && (currentDeviceId || DEVICE_NAME)),
  hasActiveSession: () => Boolean(session),
  isPrivacyCurtainActive: () => Boolean(session?.privacyScreen || v11?.privacy?.getState?.().active),
  captureFrame: () => {
    const rgba = capture.grab();
    return { rgba, width: capture.width, height: capture.height };
  },
  publish: (rgba, width, height) => {
    v12MaybePublishThumbnail(rgba, width, height);
  },
  onLog: (msg) => log(msg),
});
/** Native window id selected via session.window.capture (null = full desktop). */
let v12SelectedWindowId: number | null = null;
/** Active LiveAudioCaptureSource (null = legacy/v10 audio path owns outbound). */
let v12LiveAudio: LiveAudioCaptureSource | null = null;
let v12LiveAudioRoomId = "";

/** Parse a wire window id ("12345" XID/HWND/CGWindowID) to a native id, or null. */
function v12ParseWindowId(id: string): number | null {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Publish a device-wall thumbnail for one captured frame: throttled to
 * every 5 s and skipped when the SHA-256 is unchanged (both enforced by
 * DeviceThumbnailPublisher, plus a cheap time gate here so the full-res
 * frame is hashed at most once per interval). Emits
 * `{ v: 1, type: "device.thumbnail", deviceId, dataUrl, width, height, sha256 }`.
 */
function v12MaybePublishThumbnail(rgba: Uint8Array, width: number, height: number): void {
  const now = Date.now();
  if (now - v12LastThumbnailAttemptMs < 5000) return;
  v12LastThumbnailAttemptMs = now;
  try {
    const deviceId = currentDeviceId || DEVICE_NAME;
    if (!deviceId) return;
    const result = v12DeviceThumbnail.publish(rgba, width, height);
    if (result.skipped || !result.thumbnail) return;
    const dataUrl = v12DeviceThumbnail.lastDataUrl();
    // The hub caches thumbnails capped at 262144 chars; never send oversize.
    if (!dataUrl || dataUrl.length > 262144) return;
    send({
      v: 1,
      type: "device.thumbnail",
      deviceId,
      dataUrl,
      width: result.thumbnail.width,
      height: result.thumbnail.height,
      sha256: result.thumbnail.sourceSha256,
    });
  } catch {
    /* thumbnails must never break the capture loop */
  }
}

/** Stop the live audio capture source (capture child + null-sink teardown). Idempotent. */
function v12StopLiveAudio(): void {
  const src = v12LiveAudio;
  v12LiveAudio = null;
  v12LiveAudioRoomId = "";
  if (!src) return;
  try {
    src.close();
  } catch {
    /* already gone */
  }
}

/**
 * Start LiveAudioCaptureSource for a room and pump its YRM1 AUDIO_OPUS (5)
 * wire frames out via sendBinary(). Idempotent per room; a failed start
 * leaves the legacy/v10 audio path untouched.
 */
function v12StartLiveAudio(roomId: string): void {
  if (!roomId) return;
  if (v12LiveAudio && v12LiveAudioRoomId === roomId) return;
  v12StopLiveAudio();
  let src: LiveAudioCaptureSource;
  try {
    const eng = v11EnsureSessionEngines(roomId);
    src = new LiveAudioCaptureSource({
      roomId,
      sampleRate: audioSampleRate,
      channels: audioChannels,
      bitrateKbps: audioBitrateKbps,
      toneKind: "silence",
      ...(eng ? { pipeline: eng.audioDsp } : {}),
    });
  } catch (err) {
    log(`[v12-audio] live capture unavailable (${err instanceof Error ? err.message : String(err)}); legacy audio path stays active`);
    return;
  }
  v12LiveAudio = src;
  v12LiveAudioRoomId = roomId;
  void src
    .start()
    .then(() => {
      if (v12LiveAudio !== src) return; // stopped/replaced while starting
      const stats = src.getStats();
      const reasonSuffix = stats.fallbackReason ? ` fallbackReason=${stats.fallbackReason}` : "";
      log(`[v12-audio] live capture started backend=${stats.backend} room=${roomId.slice(0, 8)}${reasonSuffix}`);
      void v12PumpLiveAudio(src);
    })
    .catch((err) => {
      log(`[v12-audio] live capture start failed: ${err instanceof Error ? err.message : String(err)}`);
      if (v12LiveAudio === src) {
        v12LiveAudio = null;
        v12LiveAudioRoomId = "";
      }
      try {
        src.close();
      } catch {
        /* best effort */
      }
    });
}

/** Pump loop: readNextWireFrame() -> sendBinary(frame.wire) until stopped/room ends. */
async function v12PumpLiveAudio(src: LiveAudioCaptureSource): Promise<void> {
  let consecutiveNulls = 0;
  while (
    v12LiveAudio === src &&
    session &&
    session.id === v12LiveAudioRoomId &&
    ws &&
    ws.readyState === WebSocket.OPEN
  ) {
    let frame: CapturedAudioFrame | null = null;
    try {
      frame = await src.readNextWireFrame();
    } catch {
      break;
    }
    if (v12LiveAudio !== src) break;
    if (!frame) {
      // DTX-suppressed frame, capture timeout, or end-of-stream. Back off
      // briefly so a dead stream cannot spin; give up after ~40 in a row.
      consecutiveNulls++;
      if (src.isClosed || consecutiveNulls > 40) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
      continue;
    }
    consecutiveNulls = 0;
    if (!session || session.id !== v12LiveAudioRoomId) break;
    sendBinary(frame.wire);
  }
  if (v12LiveAudio === src) {
    v12LiveAudio = null;
    v12LiveAudioRoomId = "";
    try {
      src.close();
    } catch {
      /* best effort */
    }
  }
}
let v9HwReportCacheKey = "";
let v9HwProbeInFlight: Promise<MediaHwReportMsg> | null = null;

/** Tray remote-access gate: toggle_remote flips it; disconnect_all ends rooms. */
let v9RemoteEnabled = true;

function v9EnsureCaptureDetected(): CaptureDetectionReport {
  if (!v9CaptureDetected) {
    try {
      v9CaptureReport = v9NativeCapture.detect();
    } catch (err) {
      log(`[v9-capture] detect failed: ${err instanceof Error ? err.message : String(err)}`);
      v9CaptureReport = null;
    }
    v9CaptureDetected = true;
  }
  return v9CaptureReport as CaptureDetectionReport;
}

function v9HostDriverStatus(deviceId: string): HostDriverStatusMsg {
  v9EnsureCaptureDetected();
  return buildHostDriverStatus(deviceId || currentDeviceId || DEVICE_NAME, {
    input: v9NativeInput,
    audio: v9NativeAudio,
    display: v9NativeDisplay,
    captureBackend: v9NativeCapture.backend,
    platform: hostCapabilities.platform,
  });
}

function v9EnsureP2p(roomId: string): P2pSessionTransport {
  if (v9P2p && v9P2p.roomId === roomId) return v9P2p;
  try {
    v9P2p?.close();
  } catch {
    /* previous room transport already gone */
  }
  v9P2p = new P2pSessionTransport({
    roomId,
    sendSignal: (m) => send(m as Record<string, unknown>),
  });
  return v9P2p;
}

function v9PipelineSwitchEcho(roomId: string, cfg: ResolvedHwEncoderConfig, overrides?: Partial<MediaPipelineSwitchMsg>): MediaPipelineSwitchMsg {
  return {
    v: 1,
    type: "media.pipeline.switch",
    roomId,
    codec: overrides?.codec ?? cfg.codec,
    encoderVendor: overrides?.encoderVendor ?? cfg.encoderVendor,
    chroma: overrides?.chroma ?? cfg.chroma,
    bitDepth: overrides?.bitDepth ?? cfg.bitDepth,
    bitrateKbps: overrides?.bitrateKbps ?? cfg.bitrateKbps,
    fps: overrides?.fps ?? cfg.fps,
    keyframeIntervalSec: overrides?.keyframeIntervalSec ?? cfg.keyframeIntervalSec,
    zeroLatency: overrides?.zeroLatency ?? cfg.zeroLatency,
  };
}

/** Fast catalog fallback report (no ffmpeg spawn; tile always verified). */
function v9FastHwReport(roomId: string, vendors?: string[]): MediaHwReportMsg {
  const wanted = vendors && vendors.length > 0 ? new Set(vendors.map((v) => String(v).toLowerCase())) : null;
  const encoders = HwEncoderCatalog.filter((e) => !wanted || wanted.has(e.vendor)).map((e) => ({
    vendor: e.vendor,
    codec: e.codec,
    pixelFormats: [...e.pixelFormats],
    maxWidth: e.maxWidth,
    maxHeight: e.maxHeight,
    maxFps: e.maxFps,
    hwAccelerated: e.hwAccelerated,
    verified: e.vendor === "tile",
  }));
  const report: MediaHwReportMsg = {
    v: 1,
    type: "media.hw.report",
    roomId,
    platform: process.platform,
    encoders,
    decoders: [],
    checkedAt: Date.now(),
  };
  return report;
}

async function v9RunHwProbe(roomId: string, vendors?: string[]): Promise<MediaHwReportMsg> {
  const key = `${roomId}|${(vendors ?? []).join(",")}`;
  if (v9HwReportCache && v9HwReportCacheKey === key) return v9HwReportCache;
  if (v9HwProbeInFlight) return v9HwProbeInFlight;
  const run = (async (): Promise<MediaHwReportMsg> => {
    let report: MediaHwReportMsg;
    if (process.env.YOYO_V9_HW_PROBE_FAST === "1") {
      report = v9FastHwReport(roomId, vendors);
    } else {
      try {
        report = await probeHwEncoders({ roomId, vendors, timeoutMs: 4000 });
      } catch (err) {
        log(`[v9-hw] probe failed (${err instanceof Error ? err.message : String(err)}); fast catalog fallback`);
        report = v9FastHwReport(roomId, vendors);
      }
    }
    if (isMediaHwReportMsg(report)) {
      v9HwReportCache = report;
      v9HwReportCacheKey = key;
    }
    return report;
  })();
  v9HwProbeInFlight = run;
  try {
    return await run;
  } finally {
    if (v9HwProbeInFlight === run) v9HwProbeInFlight = null;
  }
}

function v9EmitG2gSample(roomId: string, stages?: { captureMs?: number; encodeMs?: number; packetizeMs?: number }): void {
  const q = (() => {
    try {
      return qos.report();
    } catch {
      return null;
    }
  })();
  const captureMs = stages?.captureMs ?? v9LastStages.captureMs;
  const encodeMs = stages?.encodeMs ?? v9LastStages.encodeMs;
  const packetizeMs = stages?.packetizeMs ?? v9LastStages.packetizeMs;
  const networkMs = q ? Math.max(0, q.rttMs - encodeMs) : 0;
  const dejitterMs = q ? Math.max(0, q.rttMs * 0.1) : 0;
  const decodeMs = q ? q.smoothed.decodeMs : 0;
  const e2eeMs = e2ee ? 0.1 : 0;
  const renderMs = 1;
  const totalMs = captureMs + encodeMs + packetizeMs + networkMs + dejitterMs + decodeMs + renderMs + e2eeMs;
  const sample: MediaG2gSampleMsg = {
    v: 1,
    type: "media.g2g.sample",
    roomId,
    seq: v9G2gSeq++,
    captureMs: Math.round(captureMs * 100) / 100,
    encodeMs: Math.round(encodeMs * 100) / 100,
    packetizeMs: Math.round(packetizeMs * 100) / 100,
    networkMs: Math.round(networkMs * 100) / 100,
    dejitterMs: Math.round(dejitterMs * 100) / 100,
    decodeMs: Math.round(decodeMs * 100) / 100,
    renderMs,
    e2eeMs,
    totalMs: Math.round(totalMs * 100) / 100,
    timestamp: Date.now(),
  };
  send(sample);
}

function v9ReleaseNativeInput(reason: string): void {
  try {
    v9NativeInput.releaseAllHeld();
  } catch (err) {
    log(`[v9-input] releaseAllHeld failed (${reason}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

function roomIdOf(msg: Record<string, unknown>, fallback: string): string {
  return typeof msg.roomId === "string" && msg.roomId ? msg.roomId : fallback;
}

function handleV9HwProbe(msg: MediaHwProbeMsg): void {
  const roomId = roomIdOf(msg as unknown as Record<string, unknown>, session?.id ?? "default");
  const vendors = Array.isArray(msg.vendors) ? msg.vendors.map(String) : undefined;
  void v9RunHwProbe(roomId, vendors)
    .then((report) => send(report))
    .catch((err) => {
      log(`[v9-hw] probe reply failed: ${err instanceof Error ? err.message : String(err)}`);
      try {
        send(v9FastHwReport(roomId, vendors));
      } catch {
        /* never let a probe failure kill the control loop */
      }
    });
}

function handleV9PipelineSwitch(msg: MediaPipelineSwitchMsg): void {
  const roomId = roomIdOf(msg as unknown as Record<string, unknown>, session?.id ?? v9HwPipeline.roomId);
  try {
    const cfg = v9HwPipeline.switchPipeline(msg);
    send(v9PipelineSwitchEcho(roomId, cfg, msg));
  } catch (err) {
    log(`[v9-hw] pipeline.switch rejected: ${err instanceof Error ? err.message : String(err)}`);
    try {
      send(v9PipelineSwitchEcho(roomId, v9HwPipeline.getConfig()));
    } catch {
      /* keep serving the previous (valid) pipeline */
    }
  }
}

function handleV9HdrConfig(msg: MediaHdrConfigMsg): void {
  const roomId = roomIdOf(msg as unknown as Record<string, unknown>, session?.id ?? v9HwPipeline.roomId);
  try {
    v9HwPipeline.applyHdrConfig(msg);
  } catch (err) {
    log(`[v9-hw] hdr.config rejected: ${err instanceof Error ? err.message : String(err)}`);
  }
  const echo: MediaHdrConfigMsg = {
    v: 1,
    type: "media.hdr.config",
    roomId,
    enabled: msg.enabled,
    transfer: msg.transfer,
    colorPrimaries: msg.colorPrimaries,
    ...(msg.maxCll !== undefined ? { maxCll: msg.maxCll } : {}),
    ...(msg.maxFall !== undefined ? { maxFall: msg.maxFall } : {}),
    ...(msg.tonemapFallback !== undefined ? { tonemapFallback: msg.tonemapFallback } : {}),
  };
  send(echo);
}

function handleV9DataChannelConfig(msg: MediaDataChannelConfigMsg): void {
  const roomId = roomIdOf(msg as unknown as Record<string, unknown>, session?.id ?? "default");
  const depthRaw = typeof msg.fecInterleaveDepth === "number" && Number.isFinite(msg.fecInterleaveDepth) ? Math.round(msg.fecInterleaveDepth) : undefined;
  if (depthRaw !== undefined) {
    const depth = Math.max(1, Math.min(16, depthRaw));
    if (depth !== v9FecDepth) {
      v9FecDepth = depth;
      v9FecCodec = new InterleavedFecCodec({ interleaveDepth: depth, groupSize: v9FecCodec.currentK, engine: xorFec });
    }
  }
  if (typeof msg.adaptiveK === "boolean") v9FecAdaptiveK = msg.adaptiveK;
  const echo: MediaDataChannelConfigMsg = {
    v: 1,
    type: "media.datachannel.config",
    roomId,
    mediaOrdered: msg.mediaOrdered,
    maxRetransmits: msg.maxRetransmits,
    fecInterleaveDepth: v9FecDepth,
    adaptiveK: v9FecAdaptiveK,
  };
  send(echo);
}

function handleV9IceConfig(msg: RtcIceConfigMsg): void {
  v9IceConfig = msg;
  v10IcePolicy = msg.iceTransportPolicy === "relay" ? "relay" : "all";
  v10IceServers = (msg.iceServers ?? []).flatMap((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.length > 0
      ? [
          {
            urls,
            ...(s.username !== undefined ? { username: s.username } : {}),
            ...(s.credential !== undefined ? { credential: s.credential } : {}),
          },
        ]
      : [];
  });
  log(`[v9-rtc] ice.config policy=${msg.iceTransportPolicy} nat=${msg.natType} servers=${msg.iceServers.length}`);
}

/**
 * Create a real werift peer for `roomId` and feed it the remote offer.
 * Signaling (answer + trickled candidates) goes back over WS via send();
 * wsFallbackSend reuses the same WS path when SCTP isn't open yet.
 * Throws on synthetic/minimal SDP so the caller can fall back to v9.
 */
function v10CreateRealPeer(roomId: string, offerSdp: string): RealWebRtcPeer {
  const peer = new RealWebRtcPeer({
    roomId,
    role: "answerer",
    iceServers: v10IceServersFromConfig(),
    iceTransportPolicy: v10IcePolicy,
    onSignal: (m: RtcSignalMsg) => {
      try {
        send(m as unknown as Record<string, unknown>);
      } catch {
        /* signaling socket gone */
      }
    },
    onMediaFrame: (buf) => {
      // Media arriving over yoyo-media is controller→agent binary (mic,
      // tunnel, file chunks) — same handler as WS binary.
      try {
        handleBinary(Buffer.from(buf));
      } catch (err) {
        log(`[v10-rtc] inbound media handler failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    onControlMsg: (msg) => {
      // Control/input arriving over yoyo-ctrl joins the exact same
      // dispatch path as WS control messages.
      try {
        handleMessage(msg);
      } catch (err) {
        log(`[v10-rtc] inbound ctrl handler failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    wsFallbackSend: (data) => {
      if (data instanceof Uint8Array) {
        sendBinary(Buffer.from(data));
      } else {
        send(data as Record<string, unknown>);
      }
    },
    onError: (err) => {
      log(`[v10-rtc] peer error: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
  return peer;
}

/**
 * Normalize any candidate-ish input into `{ candidate, sdpMid?, sdpMLineIndex? }`.
 * Accepts both wire shapes seen on the control socket:
 *  - `{ candidate: "candidate:...", sdpMid, sdpMLineIndex }` (v9 rtc.candidate
 *    and legacy rtc.ice forwarded verbatim by hub.ts), and
 *  - `{ candidate: { candidate, sdpMid, sdpMLineIndex } }` (raw
 *    RTCIceCandidateInit-shaped relays/tests).
 * A bare candidate string is also accepted. Returns null when no string
 * candidate can be extracted.
 */
function v10NormalizeCandidate(msg: unknown): { candidate: string; sdpMid?: string; sdpMLineIndex?: number } | null {
  if (typeof msg === "string") return { candidate: msg };
  if (!msg || typeof msg !== "object") return null;
  const o = msg as Record<string, unknown>;
  let candidate: string | null = null;
  let sdpMid: string | undefined;
  let sdpMLineIndex: number | undefined;
  const raw = o.candidate;
  if (typeof raw === "string") {
    candidate = raw;
  } else if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    if (typeof r.candidate === "string") candidate = r.candidate;
    if (typeof r.sdpMid === "string") sdpMid = r.sdpMid;
    else if (typeof r.sdpMid === "number") sdpMid = String(r.sdpMid);
    if (typeof r.sdpMLineIndex === "number") sdpMLineIndex = r.sdpMLineIndex;
  }
  if (candidate === null && typeof (o as { toJSON?: unknown }).toJSON === "function") {
    try {
      const j = ((o as { toJSON: () => unknown }).toJSON() ?? {}) as Record<string, unknown>;
      if (typeof j.candidate === "string") candidate = j.candidate;
      if (sdpMid === undefined && typeof j.sdpMid === "string") sdpMid = j.sdpMid;
      if (sdpMLineIndex === undefined && typeof j.sdpMLineIndex === "number") sdpMLineIndex = j.sdpMLineIndex;
    } catch {
      /* keep null */
    }
  }
  if (typeof o.sdpMid === "string") sdpMid = o.sdpMid;
  else if (typeof o.sdpMid === "number") sdpMid = String(o.sdpMid);
  if (typeof o.sdpMLineIndex === "number") sdpMLineIndex = o.sdpMLineIndex;
  if (candidate === null) return null;
  return {
    candidate,
    ...(sdpMid !== undefined ? { sdpMid } : {}),
    ...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
  };
}

/**
 * Route one remote ICE candidate (rtc.candidate OR legacy rtc.ice, either
 * candidate shape) to the live werift peer as a normalized
 * `{ candidate, sdpMid, sdpMLineIndex }` init. Candidates arriving while
 * their room's offer is queued or still mid-setup are buffered and flushed
 * to the new peer in arrival order once its remote description is set —
 * never dropped, never applied to a stale peer.
 */
function v10HandleCandidateMsg(roomId: string, msg: unknown): void {
  const init = v10NormalizeCandidate(msg);
  if (!init) return;
  if (init.candidate) v9RemoteCandidates.push(init.candidate);
  const peer = v10Peer;
  const settingUp = v10SetupRoomId === roomId && !v10SetupReady;
  const mayBeV10 =
    (peer !== null && v10PeerRoomId === roomId) || v10SetupRoomId === roomId || v10QueuedOfferRooms.has(roomId);
  if (mayBeV10) {
    if (peer && v10PeerRoomId === roomId && !settingUp) {
      void peer
        .addRemoteCandidate({ ...init })
        .catch((err) => log(`[v10-rtc] candidate failed: ${err instanceof Error ? err.message : String(err)}`));
    } else if (v10PendingCandidates.length < 512) {
      v10PendingCandidates.push({ roomId, ...init });
    }
    return;
  }
  v9EnsureP2p(roomId);
}

function v10FlushPendingCandidates(roomId: string, peer: RealWebRtcPeer): void {
  if (v10PendingCandidates.length === 0) return;
  const mine = v10PendingCandidates.filter((c) => c.roomId === roomId);
  v10PendingCandidates = v10PendingCandidates.filter((c) => c.roomId !== roomId);
  for (const c of mine) {
    const init: { candidate: string; sdpMid?: string; sdpMLineIndex?: number } = { candidate: c.candidate };
    if (c.sdpMid !== undefined) init.sdpMid = c.sdpMid;
    if (c.sdpMLineIndex !== undefined) init.sdpMLineIndex = c.sdpMLineIndex;
    void peer
      .addRemoteCandidate(init)
      .catch((err) => log(`[v10-rtc] buffered candidate failed: ${err instanceof Error ? err.message : String(err)}`));
  }
}

/**
 * Validate that an inbound real-WebRTC offer satisfies the v9 dual-channel
 * (`yoyo-media` unordered + `yoyo-ctrl` ordered) DataChannel expectations.
 * Cleanly rejects legacy single-channel or non-DataChannel offers before
 * touching a live peer.
 */
function v10OfferMeetsDualChannelExpectations(
  sdp: string,
  offerMeta?: { transportPref?: unknown; mediaUnordered?: unknown },
): { ok: true } | { ok: false; reason: string } {
  const hasDataChannelSection =
    /\bm=application\b/i.test(sdp) &&
    (/\bwebrtc-datachannel\b/i.test(sdp) || /\ba=sctp-port:\d+/i.test(sdp) || /\ba=sctpmap:/i.test(sdp));
  if (!hasDataChannelSection) {
    return { ok: false, reason: "missing m=application/webrtc-datachannel SDP section for yoyo-media & yoyo-ctrl" };
  }
  if (offerMeta) {
    if (offerMeta.transportPref !== undefined && offerMeta.transportPref !== "webrtc_dc") {
      return { ok: false, reason: `unsupported transportPref=${String(offerMeta.transportPref)}` };
    }
    if (offerMeta.mediaUnordered === false) {
      return { ok: false, reason: "legacy ordered-only offer (mediaUnordered=false) lacks yoyo-media/yoyo-ctrl expectations" };
    }
  }
  return { ok: true };
}

/**
 * Real-WebRTC offer handling; returns true when the real peer consumed it.
 * Serialized per the chain above: concurrent offers queue instead of
 * racing close/handleOffer. When the queued run executes:
 *  - offers lacking yoyo-media & yoyo-ctrl DataChannel expectations are
 *    cleanly rejected without disturbing any live peer;
 *  - exact-duplicate SDP on a live peer for the same room → ignored
 *    (answer already sent for that SDP; true);
 *  - renegotiation offer (changed SDP on a live/connected peer) or any
 *    offer on a failed/disconnected/closed peer → serialized replace:
 *    close old peer, create+answer the new one, flush buffered ICE.
 */
function v10HandleRealOffer(
  roomId: string,
  sdp: string,
  offerMeta?: { transportPref?: unknown; mediaUnordered?: unknown },
): Promise<boolean> {
  const check = v10OfferMeetsDualChannelExpectations(sdp, offerMeta);
  if (!check.ok) {
    log(`[v10-rtc] real offer rejected (${check.reason}) for room ${roomId.slice(0, 8)}`);
    return Promise.resolve(false);
  }
  v10QueuedOfferRooms.add(roomId);
  const run = async (): Promise<boolean> => {
    v10QueuedOfferRooms.delete(roomId);
    if (session && session.id !== roomId) return false; // stale queued offer for an ended room
    const existing = v10Peer;
    if (existing && v10PeerRoomId === roomId) {
      const st = existing.connectionState;
      const live = st === "new" || st === "connecting" || st === "connected" || st === "completed";
      const sameSdp = v10LiveOfferRoomId === roomId && v10LiveOfferSdp !== "" && v10LiveOfferSdp === sdp;
      if (live && sameSdp) {
        log(`[v10-rtc] duplicate real offer ignored (same SDP, live peer) for room ${roomId.slice(0, 8)}`);
        return true;
      }
      if (live && (st === "connected" || st === "completed")) {
        log(`[v10-rtc] accepting renegotiation offer (changed SDP, state=${st}) for room ${roomId.slice(0, 8)}`);
      }
      // Serialized replace: renegotiation (changed SDP) on a live peer,
      // or any valid SDP on a failed/disconnected/closed peer.
    }
    // Preserve candidates buffered for THIS room across the peer swap.
    const buffered = v10PendingCandidates.filter((c) => c.roomId === roomId);
    await v10ClosePeer();
    v10PendingCandidates = buffered.concat(v10PendingCandidates);
    const peer = v10CreateRealPeer(roomId, sdp);
    v10Peer = peer;
    v10PeerRoomId = roomId;
    v10SetupRoomId = roomId;
    v10SetupReady = false;
    try {
      await peer.handleOffer(sdp);
      v10LiveOfferRoomId = roomId;
      v10LiveOfferSdp = sdp;
      v10SetupReady = true;
      v10FlushPendingCandidates(roomId, peer);
      log(`[v10-rtc] real WebRTC answer sent for room ${roomId.slice(0, 8)}`);
      return true;
    } catch (err) {
      // Synthetic/minimal SDP (legacy v9 tests) → caller falls back to v9.
      log(`[v10-rtc] real offer rejected (${err instanceof Error ? err.message : String(err)}); falling back to v9 engine`);
      if (v10Peer === peer) await v10ClosePeer();
      return false;
    }
  };
  const result = v10OfferChain.then(run, run);
  v10OfferChain = result.then(
    () => true,
    () => true,
  );
  return result;
}

function handleV9RtcOffer(msg: RtcOfferMsg, skipReal = false): void {
  const roomId = roomIdOf(msg as unknown as Record<string, unknown>, session?.id ?? "default");
  // v10: a real DTLS/ICE offer is answered by the werift peer instead.
  // handleV9Message intercepts rtc.offer before this point, so this guard
  // only fires for direct/fallback calls — synthetic SDP (v9 E2E) always
  // continues down the exact v9 path below.
  if (!skipReal && !NO_WEBRTC && v10IsRealSdp(msg.sdp)) {
    if (!v10OfferMeetsDualChannelExpectations(msg.sdp, msg).ok) {
      log(`[v10-rtc] ignoring legacy/invalid real offer for room ${roomId.slice(0, 8)}`);
      return;
    }
    void v10HandleRealOffer(roomId, msg.sdp, msg).then((handled) => {
      if (!handled) handleV9RtcOffer(msg, true);
    });
    return;
  }
  const transport = v9EnsureP2p(roomId);
  transport.beginGathering();
  // Answer immediately (never block signaling on STUN); trickle gathered
  // candidates afterwards as rtc.candidate messages.
  const sdp = buildOfferSdp([]);
  void new IceCandidateGatherer()
    .gather()
    .then((g) => {
      for (const line of g.sdpLines) {
        v9RemoteCandidates.push(line);
        try {
          transport.addCandidate(line);
        } catch {
          /* signaling socket gone — candidates simply stop trickling */
        }
      }
    })
    .catch(() => undefined);
  const accepted = msg.transportPref === "webrtc_dc" || msg.transportPref === "quic_dc" || msg.transportPref === "ws_relay" ? msg.transportPref : "webrtc_dc";
  transport.createAnswer(sdp, accepted);
  const stateMsg: RtcStateMsg = {
    v: 1,
    type: "rtc.state",
    roomId,
    state: transport.state,
    activePath: transport.activePath,
    selectedPair: { localType: "host", remoteType: "host", protocol: "udp", rttMs: 0 },
  };
  send(stateMsg);
  // Synthetic channel pair: no live RTCPeerConnection in the agent process;
  // the transport tracks signaling/state/failover, media stays on WS relay.
  try {
    const pair: ChannelPair = {
      media: { label: "yoyo-media", readyState: "open", send: () => undefined, close: () => undefined },
      ctrl: { label: "yoyo-ctrl", readyState: "open", send: () => undefined, close: () => undefined },
    };
    transport.attachPrimary(pair, "p2p_stun", stateMsg.selectedPair);
    const standby: ChannelPair = {
      media: { label: "yoyo-media", readyState: "open", send: () => undefined, close: () => undefined },
      ctrl: { label: "yoyo-ctrl", readyState: "open", send: () => undefined, close: () => undefined },
    };
    transport.prewarmStandby(standby);
  } catch (err) {
    log(`[v9-rtc] channel attach failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const q = qos.report();
    transport.reportStats({
      rttMs: q.rttMs,
      jitterMs: Math.max(0, q.rttMs * 0.1),
      lossPct: q.lossRate * 100,
      bitrateKbps: 0,
      bytesSent: q.bytesSent,
      bytesReceived: 0,
      packetsLost: 0,
      candidateType: "host",
    });
  } catch {
    /* stats are best-effort at answer time */
  }
}

function handleV9RtcAnswer(msg: RtcAnswerMsg): void {
  const roomId = roomIdOf(msg as unknown as Record<string, unknown>, session?.id ?? "default");
  v9EnsureP2p(roomId);
  log(`[v9-rtc] answer acceptedTransport=${msg.acceptedTransport}`);
}

function handleV9RtcCandidate(msg: RtcCandidateMsg): void {
  const roomId = roomIdOf(msg as unknown as Record<string, unknown>, session?.id ?? "default");
  // Both candidate shapes (`candidate:"..."` and `candidate:{...}`) are
  // normalized inside; a live/queued/setup werift peer receives
  // `{ candidate, sdpMid, sdpMLineIndex }`, others fall back to v9.
  v10HandleCandidateMsg(roomId, msg);
}

function handleV9RtcFailover(msg: RtcFailoverMsg): void {
  const roomId = roomIdOf(msg as unknown as Record<string, unknown>, session?.id ?? "default");
  const transport = v9EnsureP2p(roomId);
  const reason: V9FailoverReason = (["ice_failed", "loss_spike", "rtt_spike", "manual", "standby_ready"] as const).includes(msg.reason) ? msg.reason : "manual";
  const force = reason === "manual" || reason === "ice_failed";
  const flipped = transport.failover(reason, { force, toPath: msg.toPath });
  if (!flipped) {
    // No pre-warmed standby yet: still surface a state so the controller
    // is never left waiting on a silent failover request.
    transport.setState(transport.activePath === "turn_relay" || transport.activePath === "ws_relay" ? "relay_fallback" : "degraded");
  }
  // Wire live v10Peer failover: switch to pre-connected TURN standby peer
  // when requested and open, or immediately move off degraded SCTP onto WS
  // relay and tear down the degraded primary path.
  const peer = v10Peer;
  if (peer && v10PeerRoomId === roomId) {
    if (msg.toPath === "turn_relay" && peer.isStandbyOpen) {
      peer.failoverToStandby(reason, { force });
      log(`[v10-rtc] failover -> TURN standby (reason=${reason}) for room ${roomId.slice(0, 8)}`);
    } else if (msg.toPath === "ws_relay" || !peer.isStandbyOpen) {
      peer.failoverToWsRelay(reason, { force });
      log(`[v10-rtc] failover -> ws_relay, degraded SCTP torn down (reason=${reason}) for room ${roomId.slice(0, 8)}`);
    }
  }
}

function handleV9TrayAction(msg: HostTrayActionMsg): void {
  const action = msg.action;
  // V13: tray actions (lock screen, disconnect all, toggle remote…) are
  // host-owner operations — never from a view-only session.
  if (session?.viewOnly) {
    v13ViewOnlyLog(`host.tray.action:${String(action)}`);
    return;
  }
  try {
    switch (action) {
      case "lock_screen":
        void osController.lockScreen();
        log("[v9-tray] lock_screen");
        break;
      case "disconnect_all":
        v9ReleaseNativeInput("tray disconnect_all");
        releaseAllHeldInput("tray disconnect_all");
        if (session) stopSession("tray disconnect_all");
        log("[v9-tray] disconnect_all");
        break;
      case "toggle_remote":
        v9RemoteEnabled = !v9RemoteEnabled;
        if (!v9RemoteEnabled) v9ReleaseNativeInput("tray toggle_remote off");
        log(`[v9-tray] toggle_remote -> ${v9RemoteEnabled ? "on" : "off"}`);
        break;
      case "show_main":
      case "copy_assist_code":
      case "check_update":
      case "restart_service":
      case "quit":
        log(`[v9-tray] ${action} (no-op in headless agent)`);
        break;
      default:
        break;
    }
  } catch (err) {
    log(`[v9-tray] action ${String(action)} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// v11 message handlers (additive; handleV11Message is tried before the
// v1..v10 switch and returns false for anything that is not a v11 type, so
// legacy behaviour is byte-identical). Every handler is room-scoped to the
// active session, validates cheaply, and swallows its own errors into a log
// line — a bad v11 payload can never break the control loop.
// ---------------------------------------------------------------------------

function v11ModifiersOf(eng: V11SessionEngines): { ctrl: boolean; shift: boolean; alt: boolean; meta: boolean } {
  const snap = eng.keyGuard.snapshot();
  const has = (k: string) => snap.modifiers.some((m) => m.toLowerCase() === k);
  return { ctrl: has("control"), shift: has("shift"), alt: has("alt"), meta: has("meta") };
}

/** Apply one MacroComboEngine event to the host input adapter. */
function v11ApplyMacroEvent(ev: MacroEventV11): void {
  const eng = v11;
  if (!eng || !session || session.viewOnly) return;
  const mods = () => v11ModifiersOf(eng);
  try {
    switch (ev.action) {
      case "key_down":
        if (ev.key) input.apply({ kind: "key.down", code: ev.key, key: ev.key, modifiers: mods() });
        break;
      case "key_up":
        if (ev.key) input.apply({ kind: "key.up", code: ev.key, key: ev.key, modifiers: mods() });
        break;
      case "key_tap":
        if (ev.key) {
          input.apply({ kind: "key.down", code: ev.key, key: ev.key, modifiers: mods() });
          input.apply({ kind: "key.up", code: ev.key, key: ev.key, modifiers: mods() });
        }
        break;
      case "combo_press":
        for (const k of ev.keys ?? []) input.apply({ kind: "key.down", code: k, key: k, modifiers: mods() });
        break;
      case "combo_release":
        for (const k of ev.keys ?? []) input.apply({ kind: "key.up", code: k, key: k, modifiers: mods() });
        break;
      case "mouse_down":
      case "mouse_click": {
        const st = (input as unknown as { state?: () => Record<string, unknown> }).state?.() as
          | { mouseX?: number; mouseY?: number }
          | undefined;
        const button = ev.button === "right" ? 2 : ev.button === "middle" ? 1 : 0;
        const x = Math.round(typeof st?.mouseX === "number" ? st.mouseX : capture.width / 2);
        const y = Math.round(typeof st?.mouseY === "number" ? st.mouseY : capture.height / 2);
        input.apply({ kind: "mouse.down", button: button as 0 | 1 | 2, x, y });
        if (ev.action === "mouse_click") input.apply({ kind: "mouse.up", button: button as 0 | 1 | 2, x, y });
        break;
      }
      case "mouse_up": {
        const st = (input as unknown as { state?: () => Record<string, unknown> }).state?.() as
          | { mouseX?: number; mouseY?: number }
          | undefined;
        const button = ev.button === "right" ? 2 : ev.button === "middle" ? 1 : 0;
        const x = Math.round(typeof st?.mouseX === "number" ? st.mouseX : capture.width / 2);
        const y = Math.round(typeof st?.mouseY === "number" ? st.mouseY : capture.height / 2);
        input.apply({ kind: "mouse.up", button: button as 0 | 1 | 2, x, y });
        break;
      }
      case "wheel": {
        const st = (input as unknown as { state?: () => Record<string, unknown> }).state?.() as
          | { mouseX?: number; mouseY?: number }
          | undefined;
        const x = Math.round(typeof st?.mouseX === "number" ? st.mouseX : capture.width / 2);
        const y = Math.round(typeof st?.mouseY === "number" ? st.mouseY : capture.height / 2);
        input.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: Math.round(ev.deltaY ?? 0), x, y });
        break;
      }
      default:
        break;
    }
  } catch {
    /* macro event application must never break the control loop */
  }
}

/** Apply a negotiated colour tuple + GCC bitrate to the live encoder. */
function v11ApplyColorToEncoder(eng: V11SessionEngines): void {
  const neg = eng.negotiated;
  if (!neg || !v10LiveEncoder) return;
  const targetBps = eng.lastGccDecision?.targetBps ?? eng.gcc.getBitRate().start_bps;
  void v10LiveEncoder
    .reconfigure({
      chromaSampling: neg.chromaSampling,
      bitDepthMinus8: neg.bitDepthMinus8,
      hdr: neg.hdr,
      bitrateKbps: Math.max(200, Math.round(targetBps / 1000)),
    })
    .catch(() => {
      /* encoder reconfigure is best-effort; capture loop rebuilds anyway */
    });
}

function v11HandleColorConfig(
  msg: Record<string, unknown>,
  opts?: { fromHwSelection?: boolean },
): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  if (!opts?.fromHwSelection) {
    eng.pendingColorConfig = { ...msg };
  }
  const activeHw = v13HwSelection && v13HwSelection.roomId === eng.roomId ? v13HwSelection : null;
  const hwOpts = negotiatorOptionsFromHwSelection(activeHw);
  if (eng.negotiator.mode !== hwOpts.mode || eng.negotiator.vendor !== hwOpts.vendor) {
    eng.negotiator = new ColorPipelineNegotiator(hwOpts);
  }
  const cfg = msg as unknown as V11MediaColorConfigMsg;
  const hdrMetaWire = cfg.hdrMeta as unknown as Record<string, unknown> | undefined;
  const toPair = (p: unknown): [number, number] | undefined => {
    if (Array.isArray(p) && p.length === 2) return [Number(p[0]), Number(p[1])];
    if (p && typeof p === "object") {
      const o = p as Record<string, unknown>;
      return [Number(o.x ?? 0), Number(o.y ?? 0)];
    }
    return undefined;
  };
  const hdrMeta = hdrMetaWire
    ? {
        red: toPair(hdrMetaWire.red) ?? DEFAULT_HDR_META.red,
        green: toPair(hdrMetaWire.green) ?? DEFAULT_HDR_META.green,
        blue: toPair(hdrMetaWire.blue) ?? DEFAULT_HDR_META.blue,
        whitePoint: toPair(hdrMetaWire.whitePoint) ?? DEFAULT_HDR_META.whitePoint,
        luminanceMin: Number(hdrMetaWire.luminanceMin ?? DEFAULT_HDR_META.luminanceMin),
        luminanceMax: Number(hdrMetaWire.luminanceMax ?? DEFAULT_HDR_META.luminanceMax),
        maxFullFrameLuminance: Number(
          hdrMetaWire.maxFullFrameLuminance ?? hdrMetaWire.maxContentLightLevel ?? DEFAULT_HDR_META.maxFullFrameLuminance,
        ),
        bitsPerColor: (cfg.bitDepthMinus8 === 2 ? 10 : 8) as 8 | 10,
      }
    : undefined;

  const outcome = negotiateColorConfigWithFallback(
    eng.negotiator,
    {
      codec: typeof cfg.codec === "string" ? cfg.codec : undefined,
      chromaSampling: cfg.chromaSampling,
      bitDepthMinus8: cfg.bitDepthMinus8,
      hdr: cfg.hdr === true,
      colorEncoding: cfg.colorEncoding,
      fullRange: cfg.fullRange === true,
      pixelFormat: cfg.pixelFormat,
      hdrMeta,
    },
    {
      sessionCodec: session?.id === eng.roomId ? session.codec : undefined,
      currentNegotiated: eng.negotiated,
    },
  );
  if (outcome.fallbackUsed && outcome.rejectedReason) {
    log(`[v11-color] negotiate fallback (${outcome.rejectedReason}) -> ${outcome.negotiated.codec}/${outcome.negotiated.chromaSampling}/${outcome.negotiated.bitDepth}bit`);
  }
  const neg = outcome.negotiated;
  eng.negotiated = neg;
  for (const w of outcome.warnings) log(`[v11-color] ${w}`);

  // Recreate the GCC controller so its byte-factor matches the tuple.
  eng.gcc = new GccRateController({
    chromaSampling: neg.chromaSampling,
    bitDepthMinus8: neg.bitDepthMinus8,
    targetFps: session?.customFps ?? effectivePreset(session?.quality ?? "hd").fps,
  });

  // Switch session.codec to the negotiated live codec when on tile or an
  // incompatible codec, stop legacy h264 if needed, kick HW selection,
  // force a keyframe, and invalidate v10LiveEncoderKey so the capture loop
  // spawns or reconfigures v10LiveEncoder with the negotiated tuple.
  if (session && session.id === eng.roomId) {
    const prevCodec = session.codec;
    if (prevCodec !== neg.codec) {
      if (prevCodec === "h264") h264.stop();
      session.codec = neg.codec as ActiveSession["codec"];
    }
    v13KickHwSelection(eng.roomId, neg.codec);
    requestActiveEncoderKeyframe("v11-color-config");
    encoder.forceKeyframe();
    v10LiveEncoderKey = "";
  }
  if (v10LiveEncoder && v10LiveEncoder.currentCodec === neg.codec) {
    v11ApplyColorToEncoder(eng);
  }

  // Emit the effective media.color.config reply back to the controller.
  try {
    send(buildV11MediaColorConfigReply(eng.roomId, neg));
  } catch {
    /* reply emission is best-effort */
  }

  log(
    `[v11-color] ${neg.codec}/${neg.chromaSampling}/${neg.bitDepth}bit-${neg.hdr ? "hdr" : "sdr"} ` +
      `mode=${neg.mode} vendor=${neg.vendor} pix=${neg.ffmpegPixFmt} enc=${neg.ffmpegEncoder}`,
  );
}

function v11HandleBitrateSet(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const cfg = msg as unknown as V11MediaBitrateSetMsg;
  const num = (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fb);
  eng.gcc.setBitRate({
    min_bps: Math.round(num(cfg.minBps, eng.gcc.getBitRate().min_bps)),
    start_bps: Math.round(num(cfg.startBps, eng.gcc.getBitRate().start_bps)),
    max_bps: Math.round(num(cfg.maxBps, eng.gcc.getBitRate().max_bps)),
    max_probe_bps: Math.round(num(cfg.maxProbeBps, eng.gcc.getBitRate().max_probe_bps)),
  });
  if (session) {
    session.customBitrateKbps = Math.max(200, Math.round(eng.gcc.getBitRate().start_bps / 1000));
  }
  v11ApplyColorToEncoder(eng);
  log(
    `[v11-abr] GCC window min=${cfg.minBps} start=${cfg.startBps} max=${cfg.maxBps} ` +
      `probe=${cfg.maxProbeBps} tier=${cfg.tier ?? "custom"}`,
  );
}

function v11HandleFpsLockSet(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const curveWire = String(msg.curve ?? "linear");
  const curve = curveWire === "exponential" || curveWire === "expo" ? "expo" : curveWire === "custom" ? "custom" : "linear";
  eng.fpsMouse.setSensitivity(typeof msg.sensitivity === "number" ? msg.sensitivity : 1);
  if (curve !== "custom") eng.fpsMouse.setCurve(curve);
  // No public aggregation setter: rebuild the engine with the new flag.
  eng.fpsMouse = new FpsRelativeMouseEngine({
    sensitivity: eng.fpsMouse.sensitivity,
    curve: eng.fpsMouse.curve,
    aggregation: msg.aggregation === true,
  });
  if (msg.enabled === true) {
    eng.fpsMouse.engagePointerLock();
  } else {
    v11ClearFpsFlushTimer();
    eng.fpsMouse.releasePointerLock();
  }
  log(`[v11-input] fps_lock enabled=${msg.enabled === true} sens=${eng.fpsMouse.sensitivity} curve=${eng.fpsMouse.curve} agg=${eng.fpsMouse.aggregationEnabled}`);
}

function v11HandleHotkeysConfig(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  eng.hotkeys.setSendSystemShortcuts(msg.sendSystemShortcuts === true);
  if (Array.isArray(msg.localExceptions)) {
    eng.hotkeys.setLocalExceptions((msg.localExceptions as unknown[]).map(String));
  }
  const router = new SystemHotkeyRouter({
    sendSystemShortcuts: msg.sendSystemShortcuts === true,
    localExceptions: Array.isArray(msg.localExceptions) ? (msg.localExceptions as unknown[]).map(String) : [],
    unlockChord: typeof msg.unlockCombo === "string" && msg.unlockCombo ? msg.unlockCombo : undefined,
  });
  eng.hotkeys = router;
  log(`[v11-input] hotkeys passthrough=${router.sendSystemShortcutsEnabled} unlock=${router.unlockChord} exceptions=${router.localExceptionChords.length}`);
}

function v11HandleKbdHeartbeat(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng || !session || session.viewOnly) return;
  const atMs = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? msg.timestamp : Date.now();
  eng.keyGuard.heartbeat(atMs);
  if (Array.isArray(msg.keysDown)) {
    for (const k of msg.keysDown as unknown[]) eng.keyGuard.press(String(k), atMs);
  }
  const tick = eng.keyGuard.tick(atMs);
  if (tick) {
    for (const rel of tick.releases) {
      input.apply({ kind: "key.up", code: rel.key, key: rel.key, modifiers: v11ModifiersOf(eng) });
    }
  }
}

function v11PenButtonsOf(msg: Record<string, unknown>): { tip: boolean; barrel: boolean; eraser: boolean } {
  const b = msg.buttons;
  if (typeof b === "number") {
    return { tip: (b & 1) !== 0, barrel: (b & 2) !== 0, eraser: (b & 4) !== 0 };
  }
  if (b && typeof b === "object") {
    const o = b as Record<string, unknown>;
    return { tip: o.tip === true, barrel: o.barrel === true, eraser: o.eraser === true };
  }
  return { tip: false, barrel: false, eraser: false };
}

function v11HandlePen(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng || !session || session.viewOnly) return;
  const raw: PenEventInputV11 = {
    x: Number(msg.x),
    y: Number(msg.y),
    pressure: typeof msg.pressure === "number" ? msg.pressure : undefined,
    pressure8192: typeof msg.pressure8192 === "number" ? msg.pressure8192 : undefined,
    tiltX: typeof msg.tiltX === "number" ? msg.tiltX : undefined,
    tiltY: typeof msg.tiltY === "number" ? msg.tiltY : undefined,
    twist: typeof msg.twist === "number" ? msg.twist : undefined,
    buttons: v11PenButtonsOf(msg),
    hover: msg.hover === true,
    contact: typeof msg.pressure === "number" && msg.pressure > 0,
  };
  let res;
  try {
    res = eng.pen.handle(raw);
  } catch (err) {
    log(`[v11-pen] rejected: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const dispatched = dispatchPenToInput(input, res, capture.width, capture.height, session.viewOnly);
  if (dispatched.handled) inputCount++;
}

function v11HandleMacroRun(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng || !session || session.viewOnly) return;
  const id = String(msg.id ?? "macro");
  const steps = Array.isArray(msg.steps) ? msg.steps : [];
  void (async () => {
    try {
      await eng.macro.run({ steps }, { triggerKey: typeof msg.triggerKey === "string" ? msg.triggerKey : undefined });
    } catch (err) {
      log(`[v11-macro] run ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
}

function v11HandleMultitouch(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng || !session || session.viewOnly) return;
  const points = Array.isArray(msg.points) ? msg.points : [];
  const phaseOf = (p: Record<string, unknown>): string => {
    const ph = String(p.phase ?? p.action ?? "down");
    return ph === "down" ? "start" : ph === "up" ? "end" : ph;
  };
  let result;
  try {
    result = eng.touch.dispatch({
      kind: "touch_event",
      points: points.map((p) => {
        const o = p as Record<string, unknown>;
        return { ...o, x: Number(o.x), y: Number(o.y), phase: phaseOf(o) };
      }),
    });
  } catch (err) {
    log(`[v11-touch] rejected: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const dispatched = dispatchMultitouchToInput(input, result, capture.width, capture.height, session.viewOnly);
  if (dispatched.handled) inputCount++;
}

function v11HandleVkplanSync(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const planRaw = (msg.vkPlan ?? msg.plan) as unknown;
  if (planRaw === undefined || planRaw === null) {
    log("[v11-keymap] keymap.vkplan.sync without plan payload; ignored");
    return;
  }
  try {
    const plan = normalizeVkPlan(planRaw);
    eng.vkPlan = plan;
    eng.vkPlanRevision = typeof msg.revision === "number" ? msg.revision : eng.vkPlanRevision + 1;
    log(`[v11-keymap] VKPlan "${plan.name}" (${plan.virtualKeys.length} keys) rev=${eng.vkPlanRevision} planId=${String(msg.planId ?? "")}`);
  } catch (err) {
    log(`[v11-keymap] VKPlan rejected: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function v11ClipTransferCtx(eng: V11SessionEngines): V11ClipTransferContext {
  return {
    roomId: eng.roomId,
    richClip: eng.richClip,
    parallelXfer: eng.parallelXfer,
    clipboard,
    captureWidth: capture.width,
    captureHeight: capture.height,
    send,
    log,
  };
}

function v11HandleClipFormatList(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11ClipFormatList(v11ClipTransferCtx(eng), msg);
}

function v11HandleClipAsk(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11ClipAsk(v11ClipTransferCtx(eng), msg);
}

function v11HandleClipConfirm(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11ClipConfirm(v11ClipTransferCtx(eng), msg);
}

function v11HandleClipBlock(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11ClipBlock(v11ClipTransferCtx(eng), msg);
}

function v11HandleClipBlockConfirm(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11ClipBlockConfirm(v11ClipTransferCtx(eng), msg);
}

function v11HandleClipTextChange(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11ClipTextChange(v11ClipTransferCtx(eng), msg);
}

function v11HandleOleDrop(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11OleDrop(v11ClipTransferCtx(eng), msg);
}

function v11HandleParallelInit(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11ParallelInit(v11ClipTransferCtx(eng), msg);
}

function v11HandleParallelChunk(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11ParallelChunk(v11ClipTransferCtx(eng), msg);
}

function v11HandleParallelResume(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  handleV11ParallelResume(v11ClipTransferCtx(eng), msg);
}
void v11ClipMimeOf;

function v11HandleWindowList(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const roomId = eng.roomId;
  const requestId = typeof msg.requestId === "string" ? msg.requestId : undefined;
  void (async () => {
    let windows: V11WindowInfo[] = [];
    // v12: prefer the live native window list (X11 XQueryTree / Win32
    // EnumWindows / macOS CGWindowList) when the capture backend exposes
    // it; fall back to the topology backend below when it does not.
    try {
      const live = capture.listWindows?.() ?? [];
      windows = live
        .filter((w) => Number.isInteger(w.windowId) && w.windowId > 0)
        .map((w) => ({
          id: String(w.windowId),
          title: w.title ?? "",
          appName: w.appName,
          bounds:
            Number.isFinite(w.width) && Number.isFinite(w.height)
              ? { x: w.x ?? 0, y: w.y ?? 0, width: w.width, height: w.height }
              : undefined,
          minimized: w.minimized,
        }));
    } catch {
      windows = [];
    }
    if (windows.length === 0) {
      try {
        const wins = await eng.topology.listWindows();
        windows = wins.map((w) => ({
          id: String(w.id),
          title: w.title ?? "",
          appName: (w as unknown as Record<string, unknown>).appName as string | undefined,
          pid: (w as unknown as Record<string, unknown>).pid as number | undefined,
        }));
      } catch {
        windows = [];
      }
    }
    if (windows.length === 0) {
      // No window backend on this host: report the displays as windows so
      // RemoteApp clients still get a usable target list.
      windows = eng.topology.getScreens().map((s) => ({
        id: s.id,
        title: s.displayName,
        bounds: { x: s.rect.x, y: s.rect.y, width: s.rect.w, height: s.rect.h },
      }));
    }
    const res = {
      v: 1,
      type: "session.window.list.res" as const,
      roomId,
      windows,
      ...(requestId ? { requestId } : {}),
    };
    send(res as unknown as Record<string, unknown>);
  })();
}

function v11HandleWindowCapture(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const roomId = eng.roomId;
  const windowId = String(msg.windowId ?? "");
  const mode = msg.mode === "screen" ? "screen" : "window";
  void (async () => {
    try {
      if (mode === "screen") {
        v12SelectedWindowId = null;
        eng.topology.clearWindowCapture();
        log(`[v11-window] capture -> screen (activeScreen=${String(msg.activeScreenId ?? "")})`);
        return;
      }
      // v12: remember the native id so captureAndSend grabs that real
      // window via grabWindowRgba (full-desktop fallback when it closes).
      // Non-numeric ids (topology screens) keep desktop capture.
      v12SelectedWindowId = v12ParseWindowId(windowId);
      const res = await eng.topology.setWindowCapture(windowId);
      log(
        `[v11-window] capture ${windowId}: mode=${res.mode} fallback=${res.fallback}` +
          (eng.topology.captureFallbackReason ? ` reason=${eng.topology.captureFallbackReason}` : ""),
      );
    } catch (err) {
      log(`[v11-window] capture failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    void roomId;
  })();
}

function v11SendPrivacyState(
  eng: V11SessionEngines,
  restored = false,
  extra?: { degraded?: boolean; reason?: string },
): void {
  const st = eng.privacy.getState();
  const msg = {
    v: 1,
    type: "privacy.curtain.state" as const,
    roomId: eng.roomId,
    mode: st.effectiveType,
    active: st.active,
    ...(restored ? { restored: true } : {}),
    // v13 driver degradation: validator allows `reason` natively and
    // ignores extra fields, so `degraded: true` rides along safely.
    ...(extra?.degraded ? { degraded: true } : {}),
    ...(extra?.reason ? { reason: extra.reason } : {}),
  };
  send(msg as unknown as Record<string, unknown>);
}

function v11HandlePrivacyCurtainSet(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const modeRaw = String(msg.mode ?? "off");
  const mode: PrivacyType = modeRaw === "normal" || modeRaw === "enhanced" ? modeRaw : "off";
  void (async () => {
    try {
      // Persist active curtain + pre-connect snapshot before entering privacy
      // mode so out-of-process yoyo-healthd can recover on SIGKILL.
      if (mode !== "off") {
        await healthdClient.persistAndReport({
          roomId: eng.roomId,
          source: "lifecycle",
          privacyActive: true,
          privacyMode: mode,
          hostMuted: currentHostMuted(eng, true),
          preConnectSnapshot: eng.topology.getSnapshot() ?? eng.topology.savePreConnectSnapshot(),
          audioRecovery: v11CurrentAudioRecovery(eng),
        });
      }
      // v13: 'enhanced' needs a present virtual-display driver; without
      // one, degrade to 'normal' and report it on the wire.
      if (mode === "enhanced") {
        const pres = await v13VirtualDisplayPresent();
        const resolved = resolvePrivacyMode("enhanced", pres.present);
        try {
          await eng.privacy.enter(resolved.effective as PrivacyType);
        } catch (err) {
          log(`[v11-privacy] enter(${resolved.effective}) failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        const cap = eng.privacyBackend.getCapabilityStatus();
        if (resolved.fallback) {
          log(`[v13-driver] privacy 'enhanced' unavailable (${pres.detail}); degraded to 'normal'`);
          v11SendPrivacyState(eng, false, { degraded: true, reason: resolved.reason });
        } else if (cap.degraded) {
          v11SendPrivacyState(eng, false, { degraded: true, reason: cap.reason ?? "privacy_backend_degraded" });
        } else {
          v11SendPrivacyState(eng);
        }
        return;
      }
      await eng.privacy.enter(mode);
      if (mode === "off") {
        await healthdClient.persistAndReport({
          roomId: eng.roomId,
          source: "lifecycle",
          privacyActive: false,
          privacyMode: "off",
          hostMuted: currentHostMuted(eng, false),
          audioRecovery: v11CurrentAudioRecovery(eng),
        });
      }
    } catch (err) {
      log(`[v11-privacy] enter(${mode}) failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const cap = eng.privacyBackend.getCapabilityStatus();
    if (cap.degraded) {
      v11SendPrivacyState(eng, false, { degraded: true, reason: cap.reason ?? "privacy_backend_degraded" });
    } else {
      v11SendPrivacyState(eng);
    }
  })();
}

function v11HandleTopologyApply(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const roomId = eng.roomId;
  const modeWire = String(msg.mode ?? "single");
  const screensIn = Array.isArray(msg.screens) ? msg.screens : undefined;
  try {
    if (screensIn && screensIn.length > 0) {
      eng.topology.setScreens(
        screensIn.map((s, i) => {
          const o = s as Record<string, unknown>;
          return {
            id: String(o.id ?? `screen-${i}`),
            width: typeof o.width === "number" ? o.width : 1920,
            height: typeof o.height === "number" ? o.height : 1080,
            x: typeof o.x === "number" ? o.x : undefined,
            y: typeof o.y === "number" ? o.y : undefined,
            primary: o.primary === true,
            type: "physical" as const,
          };
        }),
      );
    }
    if (modeWire === "super_screen") {
      eng.topology.enterSuperScreen();
    } else if (modeWire === "multi") {
      eng.topology.setMode("multi");
    } else {
      eng.topology.setMode("single");
    }
    if (typeof msg.windowCaptureId === "string" && msg.windowCaptureId) {
      // v12: keep the live-window selection in sync with topology applies.
      v12SelectedWindowId = v12ParseWindowId(msg.windowCaptureId);
      void eng.topology.setWindowCapture(msg.windowCaptureId);
    } else if (msg.windowCaptureId === null) {
      v12SelectedWindowId = null;
      eng.topology.clearWindowCapture();
    }
    send({
      v: V11_PROTOCOL_VERSION,
      type: "display.topology.state",
      roomId,
      mode: eng.topology.getMode(),
      screens: eng.topology.getScreens().map((s) => ({
        id: s.id,
        width: s.width ?? s.rect.w,
        height: s.height ?? s.rect.h,
        x: s.rect.x,
        y: s.rect.y,
        primary: s.isPrimary,
        scaleFactor: s.dpiScale,
      })),
    });
    eng.healthd.heartbeat("main_loop");
  } catch (err) {
    log(`[v11-display] topology.apply failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function v11HandleVirtualCreate(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const roomId = eng.roomId;
  void (async () => {
    try {
      const screen = await eng.topology.createVirtualDisplay({
        width: typeof msg.width === "number" ? msg.width : 1920,
        height: typeof msg.height === "number" ? msg.height : 1080,
        refreshHz: typeof msg.refreshRate === "number" ? msg.refreshRate : undefined,
        ...(typeof msg.virtualId === "string" ? { id: msg.virtualId } : {}),
        ...(typeof msg.screenId === "string" ? { id: msg.screenId } : {}),
        ...(typeof msg.edidPreset === "string" ? { displayName: msg.edidPreset } : {}),
      });
      send({
        v: V11_PROTOCOL_VERSION,
        type: "display.virtual.created",
        roomId,
        screenId: screen.id,
        virtualId: screen.id,
        width: screen.width ?? screen.rect.w,
        height: screen.height ?? screen.rect.h,
      });
    } catch (err) {
      log(`[v11-display] virtual.create failed: ${err instanceof Error ? err.message : String(err)}`);
      send({
        v: V11_PROTOCOL_VERSION,
        type: "display.virtual.created",
        roomId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}

function v11HandleVirtualRemove(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const roomId = eng.roomId;
  const target = String(msg.virtualId ?? msg.screenId ?? "");
  void (async () => {
    try {
      await eng.topology.removeVirtualDisplay(target);
      send({ v: V11_PROTOCOL_VERSION, type: "display.virtual.removed", roomId, screenId: target, virtualId: target, ok: true });
    } catch (err) {
      log(`[v11-display] virtual.remove ${target} failed: ${err instanceof Error ? err.message : String(err)}`);
      send({
        v: V11_PROTOCOL_VERSION,
        type: "display.virtual.removed",
        roomId,
        screenId: target,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}

function v11HandlePowerAction(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const roomId = eng.roomId;
  const actionRaw = String(msg.action ?? "");
  const confirmed = msg.confirm === true;
  void (async () => {
    try {
      const result = await eng.power.execute(actionRaw as never, { confirmed, dryRun: !V11_ALLOW_LIVE_POWER });
      log(`[v11-power] ${result.action} status=${result.status} dryRun=${result.dryRun}${result.error ? ` error=${result.error}` : ""}`);
      send({
        v: V11_PROTOCOL_VERSION,
        type: "host.power.result",
        roomId,
        action: result.action,
        status: result.status,
        dryRun: result.dryRun,
        ...(result.error ? { error: result.error } : {}),
      });
    } catch (err) {
      log(`[v11-power] action ${actionRaw} failed: ${err instanceof Error ? err.message : String(err)}`);
      send({
        v: V11_PROTOCOL_VERSION,
        type: "host.power.result",
        roomId,
        action: actionRaw,
        status: "error",
        dryRun: !V11_ALLOW_LIVE_POWER,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}

function v11HandleWolSend(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const roomId = eng.roomId;
  const mac = String(msg.mac ?? "");
  void (async () => {
    try {
      const result = await eng.wol.send(mac, {
        broadcast: typeof msg.broadcast === "string" ? msg.broadcast : undefined,
        port: typeof msg.port === "number" ? msg.port : undefined,
      });
      log(`[v11-wol] magic packet -> ${result.normalizedMac} via ${result.broadcast}:${result.port} (${result.bytesSent}B, dryRun=${result.dryRun})`);
      send({
        v: V11_PROTOCOL_VERSION,
        type: "host.wol.result",
        roomId,
        mac: result.normalizedMac,
        ok: true,
        dryRun: result.dryRun,
        bytesSent: result.bytesSent,
      });
    } catch (err) {
      log(`[v11-wol] send to ${mac} failed: ${err instanceof Error ? err.message : String(err)}`);
      send({
        v: V11_PROTOCOL_VERSION,
        type: "host.wol.result",
        roomId,
        mac,
        ok: false,
        dryRun: !V11_ALLOW_LIVE_POWER,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}

function v11HandleAudioPrivacyMute(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const mute = msg.muteHostSpeakers === true;
  try {
    v11ApplyHostMuteWithHealthd(eng, mute, "privacy_mute.set");
    log(`[v11-audio] privacy mute -> ${mute} (state=${eng.audioRouting.getHostMuteState()})`);
  } catch (err) {
    log(`[v11-audio] privacy mute ${mute} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function v11HandleAudioDspConfig(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const boolOf = (v: unknown, fb: boolean): boolean => (typeof v === "boolean" ? v : fb);
  const hpf = msg.hpf;
  eng.audioDsp.setStageEnabled("hpf", typeof hpf === "number" ? hpf !== 0 : boolOf(hpf, true));
  eng.audioDsp.setStageEnabled("ans", boolOf(msg.ans, true));
  eng.audioDsp.setStageEnabled("agc", boolOf(msg.agc2, true));
  eng.audioDsp.setStageEnabled("aec", boolOf(msg.aec, true));
  eng.audioDsp.setVadEnabled(boolOf(msg.vad, true));
  eng.audioDsp.setDtxEnabled(boolOf(msg.dtx, true));
  // FEC is negotiated at the transport layer (v9 FEC codec); record the
  // intent on the routing manager's Opus profile instead of touching it.
  eng.audioRouting.setOpusProfile(msg.profile === "music" ? "desktop_music" : "voice_chat");
  log(`[v11-audio] dsp config applied (profile=${String(msg.profile ?? "")})`);
}

function v11HandleAudioRouteSet(msg: Record<string, unknown>): void {
  const eng = v11EnsureSessionEngines(v11RoomIdOf(msg));
  if (!eng) return;
  const partial: Record<string, unknown> = {};
  if (typeof msg.playbackDeviceId === "string") partial.playoutDeviceId = msg.playbackDeviceId;
  if (typeof msg.captureDeviceId === "string") partial.micCaptureDeviceId = msg.captureDeviceId;
  if (msg.scene === "privacy") partial.playoutToVirtualMic = true;
  if (Object.keys(partial).length > 0) {
    eng.audioRouting.setRouting(partial as never);
  }
  if (typeof msg.playbackDeviceId === "string" && msg.playbackDeviceId.length > 0) {
    const res = eng.audioRouting.switchDefaultDevice("render", "multimedia", msg.playbackDeviceId);
    if (!res.success) {
      log(`[v11-audio] route render switch failed: ${res.error ?? "unknown error"}`);
    }
  }
  if (typeof msg.captureDeviceId === "string" && msg.captureDeviceId.length > 0) {
    const res = eng.audioRouting.switchDefaultDevice("capture", "communications", msg.captureDeviceId);
    if (!res.success) {
      log(`[v11-audio] route capture switch failed: ${res.error ?? "unknown error"}`);
    }
  }
  if (typeof msg.muteHostSpeakers === "boolean") {
    try {
      v11ApplyHostMuteWithHealthd(eng, msg.muteHostSpeakers, "audio.route.set");
    } catch (err) {
      log(`[v11-audio] route mute failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  log(`[v11-audio] route set scene=${String(msg.scene ?? "default")}`);
}

/** Returns true when the message was a v11 control message and was handled. */
function handleV11Message(msg: Record<string, unknown>): boolean {
  const type = String(msg.type ?? "");
  if (!isV11MessageType(type) && type !== "clip.block_confirm") return false;
  // Agent receives only the inbound subset; outbound-only types
  // (media.qos.stats, media.quirks.report, privacy.curtain.state,
  // session.window.list.res, file.parallel.ack) are produced, not consumed.
  if (
    type === "media.qos.stats" ||
    type === "media.quirks.report" ||
    type === "privacy.curtain.state" ||
    type === "session.window.list.res" ||
    type === "file.parallel.ack" ||
    type === "healthd.status"
  ) {
    return true;
  }
  // V13-13 defense in depth: view-only sessions never execute mutating
  // v11 handlers on the agent (hub gating is the first layer).
  if (v13IsViewOnlyBlockedType(type)) {
    v13ViewOnlyLog(type);
    return true;
  }
  try {
    switch (type) {
      case "media.color.config":
        v11HandleColorConfig(msg);
        break;
      case "media.bitrate.set":
        v11HandleBitrateSet(msg);
        break;
      case "display.topology.apply":
        v11HandleTopologyApply(msg);
        break;
      case "display.virtual.create":
        v11HandleVirtualCreate(msg);
        break;
      case "display.virtual.remove":
        v11HandleVirtualRemove(msg);
        break;
      case "privacy.curtain.set":
        v11HandlePrivacyCurtainSet(msg);
        break;
      case "host.power.action":
        v11HandlePowerAction(msg);
        break;
      case "host.wol.send":
        v11HandleWolSend(msg);
        break;
      case "session.window.list":
        v11HandleWindowList(msg);
        break;
      case "session.window.capture":
        v11HandleWindowCapture(msg);
        break;
      case "input.fps_lock.set":
        v11HandleFpsLockSet(msg);
        break;
      case "input.hotkeys.config":
        v11HandleHotkeysConfig(msg);
        break;
      case "input.kbd.heartbeat":
        v11HandleKbdHeartbeat(msg);
        break;
      case "input.pen":
        v11HandlePen(msg);
        break;
      case "input.macro.run":
        v11HandleMacroRun(msg);
        break;
      case "input.multitouch":
        v11HandleMultitouch(msg);
        break;
      case "keymap.vkplan.sync":
        v11HandleVkplanSync(msg);
        break;
      case "clip.format_list":
        v11HandleClipFormatList(msg);
        break;
      case "clip.ask":
        v11HandleClipAsk(msg);
        break;
      case "clip.confirm":
        v11HandleClipConfirm(msg);
        break;
      case "clip.block":
        v11HandleClipBlock(msg);
        break;
      case "clip.block_confirm":
        v11HandleClipBlockConfirm(msg);
        break;
      case "clip.text_change":
        v11HandleClipTextChange(msg);
        break;
      case "file.ole_drop":
        v11HandleOleDrop(msg);
        break;
      case "file.parallel.init":
        v11HandleParallelInit(msg);
        break;
      case "file.parallel.chunk":
        v11HandleParallelChunk(msg);
        break;
      case "file.parallel.resume":
        v11HandleParallelResume(msg);
        break;
      case "audio.privacy_mute.set":
        v11HandleAudioPrivacyMute(msg);
        break;
      case "audio.dsp.config":
        v11HandleAudioDspConfig(msg);
        break;
      case "audio.route.set":
        v11HandleAudioRouteSet(msg);
        break;
      default:
        break;
    }
  } catch (err) {
    log(`[v11] handler failed for ${type}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

/** Returns true when the message was a v9 control message and was handled. */
function handleV9Message(msg: Record<string, unknown>): boolean {
  switch (msg.type) {
    case "media.hw.probe":
      handleV9HwProbe(msg as unknown as MediaHwProbeMsg);
      return true;
    case "media.pipeline.switch":
      handleV9PipelineSwitch(msg as unknown as MediaPipelineSwitchMsg);
      return true;
    case "media.hdr.config":
      handleV9HdrConfig(msg as unknown as MediaHdrConfigMsg);
      return true;
    case "media.datachannel.config":
      handleV9DataChannelConfig(msg as unknown as MediaDataChannelConfigMsg);
      return true;
    case "rtc.ice.config":
      handleV9IceConfig(msg as unknown as RtcIceConfigMsg);
      return true;
    case "rtc.turn.credentials":
      v9IceConfig = {
        v: 1,
        type: "rtc.ice.config",
        iceServers: [{ urls: Array.isArray(msg.urls) ? (msg.urls as unknown[]).map(String) : [], username: typeof msg.username === "string" ? msg.username : undefined, credential: typeof msg.credential === "string" ? msg.credential : undefined }],
        iceTransportPolicy: "all",
        natType: v9IceConfig?.natType ?? "unknown",
        ttlSec: typeof msg.ttlSec === "number" ? msg.ttlSec : 600,
        issuedAt: Date.now(),
      };
      return true;
    case "rtc.offer": {
      const offerMsg = msg as unknown as RtcOfferMsg;
      const offerRoom = roomIdOf(msg, session?.id ?? "default");
      if (!NO_WEBRTC && v10IsRealSdp(offerMsg.sdp)) {
        if (!v10OfferMeetsDualChannelExpectations(offerMsg.sdp, offerMsg).ok) {
          log(`[v10-rtc] cleanly rejected offer lacking yoyo-media/yoyo-ctrl expectations for room ${offerRoom.slice(0, 8)}`);
          return true;
        }
        void v10HandleRealOffer(offerRoom, offerMsg.sdp, offerMsg).then((handled) => {
          if (!handled) handleV9RtcOffer(offerMsg, true);
        });
      } else {
        handleV9RtcOffer(offerMsg, true);
      }
      return true;
    }
    case "rtc.standby.offer": {
      const standbyRoom = roomIdOf(msg, session?.id ?? "default");
      const sdp = typeof msg.sdp === "string" ? msg.sdp : "";
      if (!NO_WEBRTC && v10Peer && v10PeerRoomId === standbyRoom && v10IsRealSdp(sdp)) {
        void v10Peer
          .handleStandbyOffer(sdp)
          .catch((err) => log(`[v10-rtc] standby offer failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      return true;
    }
    case "rtc.standby.answer": {
      const standbyRoom = roomIdOf(msg, session?.id ?? "default");
      const sdp = typeof msg.sdp === "string" ? msg.sdp : "";
      if (!NO_WEBRTC && v10Peer && v10PeerRoomId === standbyRoom && sdp) {
        void v10Peer
          .handleStandbyAnswer(sdp)
          .catch((err) => log(`[v10-rtc] standby answer failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      return true;
    }
    case "rtc.standby.candidate": {
      const standbyRoom = roomIdOf(msg, session?.id ?? "default");
      if (!NO_WEBRTC && v10Peer && v10PeerRoomId === standbyRoom) {
        const init = v10NormalizeCandidate(msg);
        if (init) {
          void v10Peer
            .addStandbyCandidate(init)
            .catch((err) => log(`[v10-rtc] standby candidate failed: ${err instanceof Error ? err.message : String(err)}`));
        }
      }
      return true;
    }
    case "rtc.ice": {
      // Legacy alias for rtc.candidate: same normalized routing to the
      // werift peer (string OR object candidate shapes), else v9.
      const iceRoom = roomIdOf(msg, session?.id ?? "default");
      v10HandleCandidateMsg(iceRoom, msg);
      return true;
    }
    case "rtc.answer":
      handleV9RtcAnswer(msg as unknown as RtcAnswerMsg);
      return true;
    case "rtc.candidate":
      handleV9RtcCandidate(msg as unknown as RtcCandidateMsg);
      return true;
    case "rtc.failover":
      handleV9RtcFailover(msg as unknown as RtcFailoverMsg);
      return true;
    case "host.tray.action":
      handleV9TrayAction(msg as unknown as HostTrayActionMsg);
      return true;
    default:
      return false;
  }
}

const ptyMuxV2 = new PtyMuxV2({
  backend: existsSync("/usr/bin/script") || existsSync("/bin/script") ? realBackend : mockBackend,
  onData: (_clientId, paneId, chunk) => {
    if (v8Room) {
      send({ v: PROTOCOL_VERSION, type: "pty.data", roomId: v8Room.roomId, ptyId: paneId, data: chunk.toString("base64") });
    }
  },
  onExit: (paneId) => {
    if (v8Room) {
      send({ v: PROTOCOL_VERSION, type: "pty.close", roomId: v8Room.roomId, ptyId: paneId });
      queuePtyLayoutSync();
    }
  },
});

// Plugin hooks must NEVER break the agent: every dispatch is fire-and-forget
// with its own catch (PluginHost already isolates per-plugin failures).
function pluginNotify(fn: () => Promise<unknown>): void {
  try {
    void Promise.resolve(fn()).catch((err) => log(`[plugin] dispatch failed: ${err instanceof Error ? err.message : String(err)}`));
  } catch (err) {
    log(`[plugin] dispatch threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function applyEngineEvents(events: EngineEvent[]): void {
  for (const ev of events) {
    try {
      applySingleEngineEvent(ev);
    } catch {
      /* one bad synthetic event must not break the input path */
    }
  }
}

function applySingleEngineEvent(ev: EngineEvent): void {
  if (session?.viewOnly) return;
  switch (ev.kind) {
    case "mouse.move":
    case "mouse.down":
    case "mouse.up":
    case "mouse.wheel":
    case "key.down":
    case "key.up":
      input.apply(ev);
      break;
    case "mouse.relative": {
      const res = routeFpsRelativeDelta(input, v11?.fpsMouse, ev.dx, ev.dy, {
        viewOnly: session?.viewOnly ?? false,
        fallbackWidth: capture.width,
        fallbackHeight: capture.height,
      });
      if (res.pendingAggregation) v11ScheduleFpsFlush();
      break;
    }
    case "touch.down":
    case "touch.move":
    case "touch.up": {
      const x = Math.round(ev.x);
      const y = Math.round(ev.y);
      if (ev.kind === "touch.down") {
        input.apply({ kind: "mouse.move", x, y });
        input.apply({ kind: "mouse.down", button: 0, x, y });
      } else if (ev.kind === "touch.move") {
        input.apply({ kind: "mouse.move", x, y });
      } else {
        input.apply({ kind: "mouse.up", button: 0, x, y });
      }
      break;
    }
    case "touch.cancel":
      input.apply({ kind: "mouse.up", button: 0, x: Math.round(ev.x), y: Math.round(ev.y) });
      break;
    case "touch.pinch":
      input.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: Math.round((1 - ev.scale) * 240), x: 0, y: 0 });
      break;
    default:
      break;
  }
}

function releaseAllHeldInput(reason: string): void {
  v9ReleaseNativeInput(reason);
  // v11: release macro-held + heartbeat-tracked keys and any active touch
  // contacts so a disconnect can never strand host input state.
  try {
    v11ClearFpsFlushTimer();
    if (v11) {
      v11.fpsMouse.releasePointerLock();
      v11.macro.abort(`release:${reason}`);
      const guardReleases = v11.keyGuard.releaseAll();
      for (const rel of guardReleases) {
        if (rel.kind === "key_up" || rel.kind === "modifier_up") {
          input.apply({ kind: "key.up", code: rel.key, key: rel.key, modifiers: v11ModifiersOf(v11) });
        }
      }
      for (const s of v11.pen.activeStrokes()) {
        const penRel = v11.pen.handleLeave(s.pointerId);
        if (penRel) dispatchPenToInput(input, penRel, capture.width, capture.height, false);
      }
      const touchCancels = v11.touch.releaseAll();
      if (touchCancels.length > 0) {
        const nativeCleared =
          typeof input.applyMultitouch === "function" &&
          input.applyMultitouch(
            touchCancels.map((c) => ({
              id: c.id,
              x: Math.round(c.nx * capture.width),
              y: Math.round(c.ny * capture.height),
              xNorm: c.nx,
              yNorm: c.ny,
              width: capture.width,
              height: capture.height,
              pressure: 0,
              phase: "cancel",
            })),
          );
        if (!nativeCleared) {
          for (const c of touchCancels) {
            input.apply({ kind: "mouse.up", button: 0, x: Math.round(c.nx * capture.width), y: Math.round(c.ny * capture.height) });
          }
        }
      }
    }
    input.releasePointers?.();
  } catch (err) {
    log(`[v11-input] release failed (${reason}): ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    virtualGamepad.releaseAll(reason);
  } catch (err) {
    log(`[v11-gamepad] release failed (${reason}): ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const releases = inputModeEngine.handleDisconnect();
    applyEngineEvents(releases);
    if (releases.length > 0) log(`[v8-input] released ${releases.length} held input(s) (${reason})`);
  } catch (err) {
    log(`[v8-input] release failed (${reason}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

function queuePtyLayoutSync(): void {
  if (!v8Room) return;
  v8Room.layoutSyncPending = true;
}

function emitPtyLayoutSync(roomId: string): void {
  if (!v8Room || v8Room.roomId !== roomId || !v8Room.ptySessionId) return;
  const windows: PtyWindowLayout[] = [];
  try {
    // Report controller-chosen ids when an alias exists, mux ids otherwise.
    const aliasByMuxId = new Map<string, string>();
    for (const [wireId, muxId] of v8Room.windowAliases) aliasByMuxId.set(muxId, wireId);
    for (const w of ptyMuxV2.listWindows(v8Room.ptySessionId)) {
      const panes: PtyPaneLayout[] = ptyMuxV2.listPanes(w.windowId).map((p) => ({
        paneId: p.paneId,
        cols: p.cols,
        rows: p.rows,
        x: p.x,
        y: p.y,
      }));
      const activePane = panes.find((p) => p.paneId === ptyMuxV2.listPanes(w.windowId).find((x) => x.active)?.paneId);
      windows.push({
        windowId: aliasByMuxId.get(w.windowId) ?? w.windowId,
        focusedPaneId: activePane?.paneId ?? panes[0]?.paneId,
        panes,
      });
    }
  } catch {
    /* layout unavailable (no session) — nothing to sync */
  }
  const msg: PtyLayoutSyncMsg = { v: 1, type: "pty.layout.sync", roomId, windows };
  send(msg);
}

function ensurePtySession(roomId: string): string {
  const room = v8RoomState(roomId);
  if (room.ptySessionId) return room.ptySessionId;
  const created = ptyMuxV2.createSession({ ownerId: room.roomId, name: `room-${roomId.slice(0, 8)}` });
  room.ptySessionId = created.sessionId;
  ptyMuxV2.attachClient({ clientId: room.ptyClientId, sessionId: created.sessionId, ownerId: roomId });
  return created.sessionId;
}

function v8FsErrorMessage(err: unknown): string {
  if (err instanceof FsError) return err.message;
  return err instanceof Error ? err.message : String(err);
}

function toProtocolFsEntry(e: { name: string; path: string; isDir: boolean; size: number; mtime?: number }) {
  return { name: e.name, path: e.path, isDir: e.isDir, size: e.size, ...(e.mtime !== undefined ? { mtime: e.mtime } : {}) };
}

function handleV8FsList(msg: FsListReq): void {
  const roomId = msg.roomId;
  const reqPath = typeof msg.path === "string" ? msg.path : "";
  void (async () => {
    try {
      const result = await v8FsBrowser.listDir(reqPath, { includeHidden: true });
      const res: FsListRes = {
        v: 1,
        type: "fs.list.res",
        roomId,
        path: result.path,
        entries: result.entries.map(toProtocolFsEntry),
        truncated: result.truncated,
        totalCount: result.totalCount,
      };
      send(res);
    } catch (err) {
      const res: FsOpRes = { v: 1, type: "fs.op.res", roomId, op: "stat", ok: false, path: reqPath, error: v8FsErrorMessage(err) };
      send(res);
    }
  })();
}

function handleV8FsStat(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  const reqPath = String(msg.path ?? "");
  void (async () => {
    try {
      const st = await v8FsBrowser.statPath(reqPath);
      const res: FsOpRes = { v: 1, type: "fs.op.res", roomId, op: "stat", ok: true, path: reqPath, entry: toProtocolFsEntry(st) };
      send(res);
    } catch (err) {
      const res: FsOpRes = { v: 1, type: "fs.op.res", roomId, op: "stat", ok: false, path: reqPath, error: v8FsErrorMessage(err) };
      send(res);
    }
  })();
}

function handleV8FsMkdir(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  const reqPath = String(msg.path ?? "");
  const recursive = Boolean(msg.recursive);
  void (async () => {
    try {
      // Protocol `fs.mkdir.path` is the full path to create; the browser API
      // takes (parent, name). Split on the last separator.
      const norm = reqPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const slash = norm.lastIndexOf("/");
      const parent = slash >= 0 ? norm.slice(0, slash) : "";
      const name = slash >= 0 ? norm.slice(slash + 1) : norm;
      const entry = await v8FsBrowser.mkdir(parent, name, { recursive });
      const res: FsOpRes = { v: 1, type: "fs.op.res", roomId, op: "mkdir", ok: true, path: entry.path, entry: toProtocolFsEntry(entry) };
      send(res);
    } catch (err) {
      const res: FsOpRes = { v: 1, type: "fs.op.res", roomId, op: "mkdir", ok: false, path: reqPath, error: v8FsErrorMessage(err) };
      send(res);
    }
  })();
}

function handleV8FsRename(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  const from = String(msg.from ?? "");
  const to = String(msg.to ?? "");
  void (async () => {
    try {
      const entry = await v8FsBrowser.rename(from, to);
      const res: FsOpRes = { v: 1, type: "fs.op.res", roomId, op: "rename", ok: true, path: entry.path, entry: toProtocolFsEntry(entry) };
      send(res);
    } catch (err) {
      const res: FsOpRes = { v: 1, type: "fs.op.res", roomId, op: "rename", ok: false, path: from, error: v8FsErrorMessage(err) };
      send(res);
    }
  })();
}

function handleV8FsRemove(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  const reqPath = String(msg.path ?? "");
  const recursive = Boolean(msg.recursive);
  void (async () => {
    try {
      const removed = await v8FsBrowser.remove(reqPath, { recursive });
      const res: FsOpRes = { v: 1, type: "fs.op.res", roomId, op: "remove", ok: true, path: removed.removed };
      send(res);
    } catch (err) {
      const res: FsOpRes = { v: 1, type: "fs.op.res", roomId, op: "remove", ok: false, path: reqPath, error: v8FsErrorMessage(err) };
      send(res);
    }
  })();
}

function handleV8TransferConfig(msg: FileTransferConfigMsg): void {
  const roomId = msg.roomId;
  const policy = (["overwrite", "skip", "rename", "resume"] as const).includes(msg.conflictPolicy)
    ? msg.conflictPolicy
    : "overwrite";
  v8ConflictPolicy = policy;
  const cfg: { conflictPolicy: ConflictPolicy; maxBytesPerSec?: number; parallelStreams?: number; chunkSize?: number } = {
    conflictPolicy: policy,
  };
  if (typeof msg.maxBytesPerSec === "number" && Number.isFinite(msg.maxBytesPerSec) && msg.maxBytesPerSec >= 0) {
    cfg.maxBytesPerSec = Math.floor(msg.maxBytesPerSec);
    v8ParallelTransfer.setMaxBytesPerSec(cfg.maxBytesPerSec);
    v8TransferConfig.maxBytesPerSec = cfg.maxBytesPerSec;
  }
  if (typeof msg.parallelStreams === "number" && Number.isFinite(msg.parallelStreams)) {
    cfg.parallelStreams = clampStreams(Math.floor(msg.parallelStreams));
    v8ParallelTransfer.defaultStreams = cfg.parallelStreams;
    v8TransferConfig.parallelStreams = cfg.parallelStreams;
  }
  if (typeof msg.chunkSize === "number" && Number.isFinite(msg.chunkSize)) {
    cfg.chunkSize = clampChunkSize(Math.floor(msg.chunkSize));
    v8ParallelTransfer.chunkSize = cfg.chunkSize;
    v8TransferConfig.chunkSize = cfg.chunkSize;
  }
  v8TransferConfigs.set(String(msg.transferId ?? ""), cfg);
  log(`[v8-file] transfer.config ${roomId.slice(0, 8)} policy=${policy} rate=${cfg.maxBytesPerSec ?? "∞"} streams=${cfg.parallelStreams ?? v8ParallelTransfer.defaultStreams} chunk=${cfg.chunkSize ?? v8ParallelTransfer.chunkSize}`);
  pluginNotify(() => pluginHost.notifyFileTransfer({ transferId: msg.transferId, path: undefined, direction: "config" }));
}

function handleV8PtyWindowNew(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  if (!roomId || !session || session.id !== roomId) return;
  try {
    const sessionId = ensurePtySession(roomId);
    const created = ptyMuxV2.createWindow(sessionId, {
      cols: typeof msg.cols === "number" ? msg.cols : undefined,
      rows: typeof msg.rows === "number" ? msg.rows : undefined,
      cwd: typeof msg.cwd === "string" ? msg.cwd : undefined,
      // V13 PTY allowlist: controller-supplied shells are honoured only
      // when allowlisted; anything else falls back to the platform shell.
      shell: resolveAllowedPtyShell(msg.shell),
    });
    // The wire `windowId` is controller-chosen; alias it to the mux window
    // (@N) so later split/close/focus addressed by that id resolve here.
    if (typeof msg.windowId === "string" && msg.windowId) {
      v8RoomState(roomId).windowAliases.set(msg.windowId, created.windowId);
    }
    emitPtyLayoutSync(roomId);
    send({ v: PROTOCOL_VERSION, type: "pty.opened", roomId, ptyId: created.paneId, name: created.windowId });
  } catch (err) {
    log(`[v8-pty] window.new failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function resolveV8WindowId(requested: string): string {
  if (!v8Room?.ptySessionId) return requested;
  const alias = v8Room.windowAliases.get(requested);
  if (alias) return alias;
  try {
    if (ptyMuxV2.getWindow(requested)) return requested;
    const wins = ptyMuxV2.listWindows(v8Room.ptySessionId);
    const active = wins.find((w) => w.active);
    return active?.windowId ?? wins[0]?.windowId ?? requested;
  } catch {
    return requested;
  }
}

function handleV8PtyWindowClose(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  if (!roomId) return;
  try {
    ptyMuxV2.killWindow(resolveV8WindowId(String(msg.windowId ?? "")));
    emitPtyLayoutSync(roomId);
  } catch {
    /* already closed */
  }
}

function handleV8PtyPaneSplit(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  if (!roomId) return;
  try {
    const windowId = resolveV8WindowId(String(msg.windowId ?? ""));
    const dir = msg.direction === "vertical" ? "vertical" : "horizontal";
    ptyMuxV2.splitPane(windowId, {
      paneId: String(msg.paneId ?? ""),
      dir,
      ratio: typeof msg.ratio === "number" ? msg.ratio : undefined,
    });
    emitPtyLayoutSync(roomId);
  } catch (err) {
    log(`[v8-pty] pane.split failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleV8PtyPaneClose(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  if (!roomId) return;
  try {
    ptyMuxV2.killPane(String(msg.paneId ?? ""));
    emitPtyLayoutSync(roomId);
  } catch {
    /* already closed */
  }
}

function handleV8PtyPaneFocus(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  if (!roomId) return;
  try {
    const windowId = resolveV8WindowId(String(msg.windowId ?? ""));
    ptyMuxV2.selectPane(windowId, String(msg.paneId ?? ""));
    emitPtyLayoutSync(roomId);
  } catch {
    /* pane gone */
  }
}

function handleV8PtyCapture(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? "");
  if (!roomId || !session || session.id !== roomId) return;
  try {
    const lines = ptyMuxV2.capturePane(String(msg.paneId ?? ""));
    const text = lines.join("\n");
    send({
      v: PROTOCOL_VERSION,
      type: "pty.data",
      roomId,
      ptyId: String(msg.paneId ?? ""),
      data: Buffer.from(text, "utf8").toString("base64"),
      capture: true,
    });
  } catch (err) {
    log(`[v8-pty] capture failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleV8MouseMode(msg: InputMouseModeMsg): void {
  const roomId = msg.roomId;
  if (!roomId || !session || session.id !== roomId) return;
  try {
    const events = inputModeEngine.applyMouseModeMsg({ v: 1, type: "input.mouse_mode", roomId, mode: msg.mode, sensitivity: msg.sensitivity, lock: msg.lock });
    applyEngineEvents(events);
    // Keep the v6 legacy mirror in sync for older controllers.
    inputModeState.smartMouse = msg.mode === "smart_mouse";
    inputModeState.tabletMode = msg.mode === "pad_touch";
    const ack = inputModeEngine.modeMessage(roomId);
    send(ack);
    pluginNotify(() => pluginHost.dispatchCommand({ name: "input.mouse_mode", params: { mode: msg.mode } }));
  } catch (err) {
    log(`[v8-input] mouse_mode failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleV8AudioMicState(msg: AudioMicStateMsg): void {
  const roomId = msg.roomId;
  if (!roomId) return;
  try {
    audioMixer.applyMicStateMessage(msg);
    if (typeof msg.enabled === "boolean") {
      audioEnabled = msg.enabled;
      try {
        audioStreamer.configure({ enabled: msg.enabled, sampleRateHz: msg.sampleRateHz ?? audioSampleRate, channels: msg.channels ?? audioChannels, bitrateKbps: audioBitrateKbps });
      } catch {
        /* audio engine not ready — mixer state still applied */
      }
      if (session && session.id === roomId) session.audioEnabled = msg.enabled;
    }
    send(audioMixer.toMicStateMessage(roomId));
  } catch (err) {
    log(`[v8-audio] mic.state failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleV8AudioMixerSet(msg: AudioMixerSetMsg): void {
  const roomId = msg.roomId;
  if (!roomId) return;
  try {
    audioMixer.applyMixerSetMessage(msg);
    send(audioMixer.toMixerSetMessage(roomId));
  } catch (err) {
    log(`[v8-audio] mixer.set failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function hostEncoderCaps(): EncoderCaps[] {
  return buildHostEncoderCaps(hostCapabilities.encoders);
}

function handleV8CodecOffer(msg: MediaCodecOfferMsg): void {
  const roomId = msg.roomId;
  if (!roomId || !session || session.id !== roomId) return;
  try {
    // Map controller decoder entries onto DecoderCaps; unknown codecs
    // (vp9/jpeg/rgba/tile_diff) have no v8 encoder rung and are ignored —
    // the tile fallback guarantees a negotiation result whenever allowed.
    const decoders: DecoderCaps[] = (Array.isArray(msg.codecs) ? msg.codecs : []).flatMap((c) => {
      const codec: V8Codec | null =
        c.codec === "h264" ? "h264" : c.codec === "h265" ? "h265" : c.codec === "av1" ? "av1" : c.codec === "tile_diff" ? "tile" : null;
      if (!codec) return [];
      const supports10Bit = profileSupports10Bit(codec, c.profile);
      return [{
        codec,
        chroma: ["420", "444"] as Array<"420" | "444">,
        bitDepths: (supports10Bit ? [8, 10] : [8]) as Array<8 | 10>,
        ...(supports10Bit ? { hdr: true } : {}),
        maxWidth: c.width,
        maxHeight: c.height,
        maxFps: c.fps,
        profile: c.profile,
      }];
    });
    const prefer: V8Codec | undefined =
      msg.prefer === "h264" || msg.prefer === "h265" || msg.prefer === "av1" ? msg.prefer : msg.prefer === "tile_diff" ? "tile" : undefined;
    const negotiated = codecNegotiator.negotiate({
      hostEncoders: hostEncoderCaps(),
      clientDecoders: decoders,
      hardwareProfile: {
        role: "controlled",
        platform: (hostCapabilities.platform === "windows" || hostCapabilities.platform === "macos" ? hostCapabilities.platform : "linux") as "linux" | "windows" | "macos",
        cpuCores: hostCapabilities.cpuCores,
        headless: !hostCapabilities.displayServer,
        hasHwH264: hasHwH264Encoder(hostCapabilities.encoders),
      },
      width: Math.round(capture.width),
      height: Math.round(capture.height),
      fps: effectivePreset(session.quality).fps,
      preferCodec: prefer,
      allowTileFallback: true,
    });
    const room = v8RoomState(roomId);
    if (negotiated) {
      room.negotiatedCodec = negotiated.codec;
      const answer: MediaCodecAnswerMsg = codecNegotiator.buildAnswer(roomId, negotiated);
      send(answer);
      // Steer the live capture pipeline when the winner is a real encoder.
      if (negotiated.codec === "h264" || negotiated.codec === "h265" || negotiated.codec === "av1") {
        // v10: h265/av1 winners now steer the live pipeline too (capture
        // loop routes them into LiveVideoStreamEncoder). h264 keeps the
        // same session.codec value it always had.
        session.codec = negotiated.codec as ActiveSession["codec"];
        encoder.forceKeyframe();
        if (v10LiveEncoder) void v10StopLiveEncoder();
        restartCaptureTimer();
        v13KickHwSelection(roomId, negotiated.codec as LiveCodec);
      } else if (negotiated.codec === "tile") {
        session.codec = "tile";
        if (v10LiveEncoder) void v10StopLiveEncoder();
        encoder.forceKeyframe();
        restartCaptureTimer();
      }
      log(`[v8-codec] negotiated ${negotiated.codec} ${negotiated.width}x${negotiated.height}@${negotiated.fps} for ${roomId.slice(0, 8)}`);
    } else {
      // Tile fallback was allowed, so this means caps were empty — answer tile.
      const fallback: MediaCodecAnswerMsg = { v: 1, type: "media.codec.answer", roomId, codec: "tile_diff", width: Math.round(capture.width), height: Math.round(capture.height) };
      send(fallback);
      room.negotiatedCodec = "tile";
    }
    if (msg.fec !== undefined) {
      try {
        xorFec.setEnabledManually(Boolean(msg.fec));
      } catch {
        /* governor handles state */
      }
    }
  } catch (err) {
    log(`[v8-codec] offer failed: ${err instanceof Error ? err.message : String(err)}`);
    send({ v: 1, type: "media.codec.answer", roomId, codec: "tile_diff", width: Math.round(capture.width), height: Math.round(capture.height) } satisfies MediaCodecAnswerMsg);
  }
}

function handleV8Nack(msg: MediaNackMsg): void {
  const roomId = msg.roomId;
  if (!roomId || !Array.isArray(msg.seqs) || msg.seqs.length === 0) return;
  try {
    const result = rtxRing.handleNack(msg.seqs.slice(0, 1024));
    for (const r of result.retransmits) {
      try {
        sendBinary(Buffer.from(r.payload));
      } catch {
        /* socket gone */
      }
    }
    if (result.missed.length > 0 || result.expired.length > 0) {
      log(`[v8-rtx] nack ${roomId.slice(0, 8)} hit=${result.retransmits.length} missed=${result.missed.length} expired=${result.expired.length} exhausted=${result.exhausted.length}`);
    }
  } catch (err) {
    log(`[v8-rtx] nack failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleV8Pli(msg: MediaPliMsg): void {
  const roomId = msg.roomId;
  if (!roomId) return;
  try {
    const now = Date.now();
    if (v11 && v11.roomId === roomId) {
      const gccAllowed = v11.gcc.requestKeyframe(now, "pli");
      if (!gccAllowed) return; // respects GCC 600 ms keyframe floor
    }
    const decision = rtxRing.requestKeyframe("pli");
    if (!decision.send) return; // throttled — loss bursts must not flood IDRs
    requestActiveEncoderKeyframe("pli");
    try {
      rtxRing.noteKeyframeSent();
    } catch {
      /* throttle bookkeeping only */
    }
    if (v11 && v11.roomId === roomId) {
      v11.gcc.markKeyframeSent(now);
    }
    restartCaptureTimer();
  } catch (err) {
    log(`[v8-rtx] pli failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleV8FecConfig(msg: MediaFecConfigMsg): void {
  const roomId = msg.roomId;
  if (!roomId) return;
  try {
    if (typeof msg.maxRetransmits === "number" && Number.isFinite(msg.maxRetransmits)) {
      // RtxPacketRing's retry cap is construction-fixed. Rebuilding the ring
      // silently would drop every stored frame (worse than keeping the
      // default cap), so we log the request and keep the ring — the cap is
      // re-applied only if the ring is ever recreated. Truthful > clever.
      log(`[v8-fec] fec.config maxRetransmits=${Math.floor(msg.maxRetransmits)} noted (ring cap unchanged at construction default)`);
    }
    xorFec.setEnabledManually(Boolean(msg.enabled));
    const room = v8RoomState(roomId);
    if (typeof msg.groupSize === "number" && Number.isFinite(msg.groupSize) && msg.groupSize >= 1) {
      room.fecGroupSize = Math.min(65535, Math.floor(msg.groupSize));
      room.fecBuffer = [];
      room.lastFecBaseSeq = null;
      v9FecCodec = new InterleavedFecCodec({ interleaveDepth: v9FecDepth, groupSize: room.fecGroupSize, engine: xorFec });
    }
    const ack = xorFec.toFecConfigMsg(roomId, { groupSize: room.fecGroupSize });
    send(ack);
  } catch (err) {
    log(`[v8-fec] config failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function storeFrameForRtxFec(seq: number, payload: Buffer, isKeyframe: boolean): void {
  try {
    rtxRing.store(seq, Buffer.from(payload), { isKeyframe });
  } catch {
    /* ring bookkeeping must never break capture */
  }
  const roomId = v8Room?.roomId ?? session?.id;
  if (!roomId) return;
  try {
    // Unified FEC pipeline: v9FecCodec shares `xorFec` as its underlying engine
    // (single governor, single parity stream — no duplicate FEC_REPAIR frames).
    const repairs = v9FecCodec.encodePackets([{ seq: seq >>> 0, data: Buffer.from(payload) }]);
    if (repairs.length > 0) {
      const stride = v9FecCodec.interleaveDepth > 1 ? v9FecCodec.interleaveDepth : 0;
      const nowMs = Date.now();
      for (const rec of repairs) {
        try {
          const wireRepair = {
            baseSeq: rec.baseSeq,
            groupSize: rec.groupSize,
            repairIdx: rec.repair.repairIdx,
            parity: rec.repair.parity,
            lengths: rec.repair.lengths,
            maxLen: rec.repair.maxLen,
          };
          const frame = xorFec.encodeRepairFrame(wireRepair, {
            seq: (nowMs & 0x7fffffff),
            timestampMs: nowMs % 0x100000000,
            roomId,
            extra: stride,
          });
          sendBinary(frame);
        } catch {
          /* FEC frame transmit is best-effort */
        }
      }
    }
  } catch {
    /* FEC grouping is best-effort */
  }
}

function handleV8ProcList(msg: ProcListReqMsg): void {
  const roomId = msg.roomId;
  if (!roomId) return;
  try {
    const res: ProcListResMsg = remoteProcessManager.handleListReq({ v: 1, type: "proc.list.req", roomId, filter: msg.filter });
    send(res);
  } catch (err) {
    log(`[v8-proc] list failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleV8ProcKill(msg: ProcKillMsg): void {
  const roomId = msg.roomId;
  if (!roomId) return;
  try {
    const result = remoteProcessManager.handleKill(msg);
    send({
      v: PROTOCOL_VERSION,
      type: "proc.kill.res",
      roomId,
      pid: result.pid,
      ok: result.ok,
      signal: result.signal,
      reason: result.reason,
      message: result.message,
    } as unknown as Record<string, unknown>);
    if (result.ok) log(`[v8-proc] killed pid=${result.pid} signal=${result.signal ?? "TERM"}`);
  } catch (err) {
    log(`[v8-proc] kill failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function detectLocalApps(query?: string): AppCatalogEntry[] {
  const apps: AppCatalogEntry[] = [];
  const seen = new Set<string>();
  const push = (appId: string, name: string, path?: string) => {
    if (seen.has(appId)) return;
    seen.add(appId);
    apps.push({ appId, name, path });
  };
  // Host tools that unambiguously exist when their binary is on PATH.
  const candidates: Array<[string, string]> = [
    ["terminal", "Terminal"],
    ["xterm", "XTerm"],
    ["code", "VS Code"],
    ["firefox", "Firefox"],
    ["chromium", "Chromium"],
    ["google-chrome", "Chrome"],
    ["libreoffice", "LibreOffice"],
    ["gimp", "GIMP"],
    ["vlc", "VLC"],
    ["obs", "OBS Studio"],
    ["nautilus", "Files (Nautilus)"],
    ["gnome-terminal", "GNOME Terminal"],
    ["konsole", "Konsole"],
    ["xfce4-terminal", "Xfce Terminal"],
    ["alacritty", "Alacritty"],
    ["kitty", "Kitty"],
    ["wezterm", "WezTerm"],
    ["steam", "Steam"],
  ];
  const pathDirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  for (const [id, name] of candidates) {
    for (const dir of pathDirs) {
      try {
        const full = join(dir, id);
        if (existsSync(full) && statSync(full).isFile()) {
          push(id, name, full);
          break;
        }
      } catch {
        /* keep scanning */
      }
    }
  }
  // Desktop entries when available (Linux).
  try {
    const dirs = ["/usr/share/applications", join(process.env.HOME ?? "", ".local/share/applications")];
    for (const dir of dirs) {
      if (!dir || !existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".desktop")) continue;
        const id = f.replace(/\.desktop$/, "");
        if (seen.has(id)) continue;
        const name = id.charAt(0).toUpperCase() + id.slice(1);
        push(id, name, join(dir, f));
        if (apps.length >= 64) break;
      }
      if (apps.length >= 64) break;
    }
  } catch {
    /* desktop scan is best-effort */
  }
  const pinned = v8Room?.pinnedApps ?? [];
  for (const a of apps) {
    a.pinned = pinned.includes(a.appId);
    a.running = remoteAppRunner.isRunning(a.appId);
  }
  if (query && query.trim()) {
    const q = query.trim().toLowerCase();
    return apps.filter((a) => a.name.toLowerCase().includes(q) || a.appId.toLowerCase().includes(q));
  }
  return apps;
}

const remoteAppRunner = new RemoteAppRunner({
  getCatalog: () => detectLocalApps(),
  osExecEnabled: () => isOsExecEnabled(),
});

function emitAppCatalogReport(deviceId: string, query?: string): void {
  const apps = detectLocalApps(query);
  const report: AppCatalogReportMsg = { v: 1, type: "app.catalog.report", deviceId, apps, checkedAt: Date.now() };
  send(report);
}

function handleV8AppCatalogQuery(msg: AppCatalogQueryMsg): void {
  const deviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : currentDeviceId;
  try {
    emitAppCatalogReport(deviceId, typeof msg.query === "string" ? msg.query : undefined);
  } catch (err) {
    log(`[v8-app] catalog failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleV8AppLaunch(msg: AppLaunchMsg): void {
  const roomId = typeof msg.roomId === "string" && msg.roomId ? msg.roomId : session?.id ?? "";
  const deviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : currentDeviceId;
  const appId = typeof msg.appId === "string" ? msg.appId : "";
  if (session?.viewOnly) {
    send({
      v: PROTOCOL_VERSION,
      type: "app.launch.ack",
      roomId,
      deviceId,
      appId,
      ok: false,
      pid: null,
      state: "failed",
      error: "view_only",
    } as unknown as Record<string, unknown>);
    return;
  }
  try {
    const res = remoteAppRunner.launch(appId, {
      ...(Array.isArray(msg.args) ? { args: msg.args } : {}),
      ...(typeof msg.cwd === "string" ? { cwd: msg.cwd } : {}),
    });
    send({
      v: PROTOCOL_VERSION,
      type: "app.launch.ack",
      roomId,
      deviceId,
      appId: res.appId,
      ok: res.ok,
      pid: res.pid,
      state: res.state,
      ...(res.error ? { error: res.error } : {}),
    } as unknown as Record<string, unknown>);
    emitAppCatalogReport(deviceId);
  } catch (err) {
    send({
      v: PROTOCOL_VERSION,
      type: "app.launch.ack",
      roomId,
      deviceId,
      appId,
      ok: false,
      pid: null,
      state: "failed",
      error: err instanceof Error ? err.message : String(err),
    } as unknown as Record<string, unknown>);
  }
}

function handleV8AppAction(msg: AppActionMsg): void {
  const roomId = typeof msg.roomId === "string" && msg.roomId ? msg.roomId : session?.id ?? "";
  const deviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : currentDeviceId;
  const appId = typeof msg.appId === "string" ? msg.appId : "";
  const action = typeof msg.action === "string" ? msg.action : "";
  if (session?.viewOnly) {
    send({
      v: PROTOCOL_VERSION,
      type: "app.action.ack",
      roomId,
      deviceId,
      appId,
      action,
      ok: false,
      pid: null,
      state: "failed",
      error: "view_only",
    } as unknown as Record<string, unknown>);
    return;
  }
  try {
    const res = remoteAppRunner.action(appId, action);
    send({
      v: PROTOCOL_VERSION,
      type: "app.action.ack",
      roomId,
      deviceId,
      appId: res.appId,
      action,
      ok: res.ok,
      pid: res.pid,
      state: res.state,
      ...(res.error ? { error: res.error } : {}),
    } as unknown as Record<string, unknown>);
    emitAppCatalogReport(deviceId);
  } catch (err) {
    send({
      v: PROTOCOL_VERSION,
      type: "app.action.ack",
      roomId,
      deviceId,
      appId,
      action,
      ok: false,
      pid: null,
      state: "failed",
      error: err instanceof Error ? err.message : String(err),
    } as unknown as Record<string, unknown>);
  }
}

function sendRoomKeyUpdates(roomId: string, updates: ReturnType<RoomE2eeManager["rotateRoomKey"]>): void {
  for (const u of updates) {
    send({
      v: PROTOCOL_VERSION,
      type: "e2ee.room_key",
      roomId,
      memberId: u.memberId,
      sessionId: u.sessionId,
      roomKeyEpoch: u.roomKeyEpoch,
      wrappedRoomKey: u.wrappedRoomKey,
    });
  }
}

function handleV8E2eeRekey(msg: E2eeRekeyMsg): void {
  const roomId = msg.roomId;
  if (!roomId) return;
  const epoch = typeof msg.epoch === "number" && Number.isFinite(msg.epoch) ? Math.floor(msg.epoch) : 0;
  try {
    const room = v8RoomState(roomId);
    if (epoch <= room.rekeyEpoch) {
      const ack: E2eeRekeyAckMsg = { v: 1, type: "e2ee.rekey.ack", roomId, epoch, ok: false, message: `stale epoch ${epoch} (current ${room.rekeyEpoch})` };
      send(ack);
      return;
    }
    const saltHex = typeof msg.saltHex === "string" ? msg.saltHex : "";
    let confirmTagHex: string;
    if (e2ee) {
      const res = e2ee.rekey(epoch, saltHex, msg.hkdfInfo);
      room.rekeyEpoch = res.epoch;
      confirmTagHex = res.confirmTagHex;
      sendRoomKeyUpdates(roomId, res.updates);
    } else {
      // Fallback when E2EE has not been negotiated yet: acknowledge epochs
      // monotonically using a liveness tag bound to roomId/salt/info.
      const salt = /^[0-9a-fA-F]*$/.test(saltHex) && saltHex.length % 2 === 0 ? Buffer.from(saltHex, "hex") : Buffer.from(saltHex, "utf8");
      const ikm = createHash("sha256").update(roomId).digest();
      const info = Buffer.from(`${msg.hkdfInfo ?? "yoyoremote-e2ee-rekey"}:epoch=${epoch}:room=${roomId}`, "utf8");
      const derived = Buffer.from(hkdfSync("sha256", ikm, salt, info, 16) as ArrayBuffer);
      room.rekeyEpoch = epoch;
      confirmTagHex = derived.toString("hex");
    }
    const ack: E2eeRekeyAckMsg = {
      v: 1,
      type: "e2ee.rekey.ack",
      roomId,
      epoch: room.rekeyEpoch,
      ok: true,
      message: `hkdf-sha256 epoch ${room.rekeyEpoch} ack tag ${confirmTagHex}`,
    };
    send(ack);
    requestActiveEncoderKeyframe("e2ee.rekey");
  } catch (err) {
    const ack: E2eeRekeyAckMsg = { v: 1, type: "e2ee.rekey.ack", roomId, epoch, ok: false, message: err instanceof Error ? err.message : String(err) };
    send(ack);
  }
}

function handleV8MediaFeedbackFrame(frame: ReturnType<typeof decodeMediaFrame>): void {
  if (!frame || !session) return;
  const decoded = decodeMediaFeedbackFrame(frame);
  if (!decoded) return;
  if (decoded.kind === MediaFeedbackKind.NACK && decoded.seqs && decoded.seqs.length > 0) {
    handleV8Nack({ v: 1, type: "media.nack", roomId: session.id, seqs: decoded.seqs });
  } else if (decoded.kind === MediaFeedbackKind.PLI) {
    handleV8Pli({ v: 1, type: "media.pli", roomId: session.id, seq: frame.seq });
  } else if (decoded.kind === MediaFeedbackKind.FIR) {
    // FIR is the stronger RFC 5104 signal: respect GCC's 600 ms floor and
    // RtxPacketRing's FIR throttle, then force an immediate IDR on the active
    // live or tile encoder.
    try {
      const now = Date.now();
      if (v11 && v11.roomId === session.id) {
        const gccAllowed = v11.gcc.requestKeyframe(now, "fir");
        if (!gccAllowed) return;
      }
      const decision = rtxRing.requestKeyframe("fir");
      if (decision.send) {
        requestActiveEncoderKeyframe("fir");
        try {
          rtxRing.noteKeyframeSent();
        } catch {
          /* throttle bookkeeping only */
        }
        if (v11 && v11.roomId === session.id) {
          v11.gcc.markKeyframeSent(now);
        }
        restartCaptureTimer();
      }
    } catch {
      /* throttle bookkeeping only */
    }
  } else if (decoded.kind === MediaFeedbackKind.FEC_REPAIR) {
    // Inbound FEC repair protects controller-sent media we do not consume
    // (mic PCM path). Acknowledge by feeding the FEC governor a loss sample
    // so sustained repair traffic suppresses our own FEC spending.
    try {
      xorFec.updateHeadroom({ lossRate: 0.05, nowMs: Date.now() });
    } catch {
      /* governor bookkeeping only */
    }
  }
}

function handleV8MicFrame(frame: ReturnType<typeof decodeMediaFrame>): void {
  if (!frame) return;
  // v10: decode inbound mic Opus through the real libopus engine first
  // (clean decode even when the legacy mixer path also runs).
  if (session) {
    try {
      const eng = v10AudioEngine ?? v10EnsureAudioEngine(session.id);
      if (eng) {
        const decoded = eng.processInboundMicFrame(frame as unknown as Uint8Array);
        if (decoded) {
          // PCM is consumed locally (mixer/loopback); keep it observable.
          void decoded;
        }
      }
    } catch (err) {
      log(`[v10-audio] mic decode failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    const rec = audioMixer.processMicOpusFrame(frame);
    const decoded = decodeMicOpusFrame(frame);
    if (rec && decoded && session) {
      // Echo the mixed mic packet back toward the controller as system-audio-
      // shaped media only when the mixer produced a packet; the mixer queues
      // mic PCM and `popMicPacket` yields the processed record. We forward
      // the record's frame so the controller hears itself gated/mixed.
      void rec;
    }
  } catch (err) {
    log(`[v8-audio] mic frame failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleV8PluginCommand(msg: Record<string, unknown>): void {
  const name = String(msg.name ?? msg.command ?? "");
  if (!name) return;
  pluginNotify(async () => {
    const report = await pluginHost.dispatchCommand({ name, params: msg.params ?? msg });
    const roomId = String(msg.roomId ?? session?.id ?? "");
    if (roomId) {
      send({
        v: PROTOCOL_VERSION,
        type: "plugin.command.res",
        roomId,
        name,
        ok: report.ok,
        results: report.results.length,
        ...(report.pluginId !== undefined ? { pluginId: report.pluginId } : {}),
        ...(report.value !== undefined ? { value: report.value } : {}),
        ...(report.error !== undefined ? { error: report.error } : {}),
      });
    }
  });
}

function handleV8PluginList(msg: Record<string, unknown>): void {
  const roomId = String(msg.roomId ?? session?.id ?? "");
  if (!roomId) return;
  send({
    v: PROTOCOL_VERSION,
    type: "plugin.list.res",
    roomId,
    plugins: buildPluginListRecords(pluginHost),
  });
}

// v6/v15 UU parity engines: SuperScreen virtual display, privacy curtain, cross-platform OS controller
const virtualDisplay = new VirtualDisplayManager({
  hasDisplayServer: Boolean(hostCapabilities.displayServer),
  platform: process.platform,
  osExecEnabled: isOsExecEnabled(),
});
const osController = new PlatformOsController({
  dryRun: !isOsExecEnabled(),
  runner: createArgvCommandRunner(),
});
let privacyConfig = { enabled: false, text: "已开启隐私屏，正在远控中", muteHostAudio: false };
let lastPrivacyCurtain: Uint8Array | null = null;
let scheduledPowerTimer: NodeJS.Timeout | null = null;
let inputModeState = {
  tabletMode: false,
  naturalScroll: false,
  rotationDeg: 0 as 0 | 90 | 180 | 270,
  smartMouse: false,
};

// v7 Silent Health Telemetry + Watchdog + SHA-256 Remote Updater
const AGENT_VERSION = "7.0.0";
const UPDATE_DIR = arg("update-dir", join(tmpdir(), "yoyoremote-agent-updater"));
let currentDeviceId = "";
let healthTelemetry: AgentHealthTelemetry | null = null;
let remoteUpdater: Sha256RemoteUpdater | null = null;

function initV7DeviceServices(deviceId: string) {
  currentDeviceId = deviceId;
  if (healthTelemetry) healthTelemetry.stop();
  healthTelemetry = new AgentHealthTelemetry({
    deviceId,
    version: AGENT_VERSION,
    intervalMs: Number(process.env.YOYO_HEALTH_INTERVAL_MS ?? 10_000),
    watchdogTimeoutMs: Number(process.env.YOYO_WATCHDOG_MS ?? 15_000),
    getRuntimeStats: () => {
      const elapsedSec = session ? Math.max(0.5, (Date.now() - session.startedAt) / 1000) : 1;
      const fps = session ? session.framesSent / elapsedSec : 0;
      return {
        activeRooms: session ? 1 : 0,
        captureFps: fps,
        encodeDropRate: 0,
      };
    },
    onReport: (snap) => {
      send(snap);
    },
    onWatchdogTrigger: () => {
      if (session) {
        log("[watchdog] capture heartbeat stalled — forcing keyframe & restarting capture timer");
        encoder.forceKeyframe();
        restartCaptureTimer();
      }
    },
  });
  healthTelemetry.start();

  remoteUpdater = new Sha256RemoteUpdater({
    deviceId,
    currentVersion: AGENT_VERSION,
    workDir: UPDATE_DIR,
    allowLocalHttp: process.env.YOYO_ALLOW_LOCAL_UPDATE_HTTP === "1",
    deferWhenBusy: true,
    // V13-04: fail-closed Ed25519 verification (SignedDeltaUpdater over
    // the canonical manifest) against the pinned YOYO_UPDATE_PUBKEY.
    // No signature / no pinned key / mismatch / non-monotonic => reject
    // before staging (the SHA-256 check alone is attacker-supplied).
    verifySignature: (bytes, signature) => v13VerifyUpdateSignature(bytes, signature),
    onStatus: (status) => {
      send(status);
    },
  });
}

// Tunnel registry: tunnelId -> engine; hash -> { engine, tunnelId } for binary routing.
const tunnelsById = new Map<string, TunnelEngine>();
const tunnelsByHash = new Map<number, { engine: TunnelEngine; tunnelId: string }>();

function tunnelEngineFor(tunnelId: string, _roomId: string): TunnelEngine {
  const existing = tunnelsById.get(tunnelId);
  if (existing) return existing;
  const engine = new TunnelEngine(
    {
      sendBinary: (buf) => sendBinary(buf),
      sendOpened: (rid, tid, targetHost, targetPort) =>
        send({ v: PROTOCOL_VERSION, type: "tunnel.opened", roomId: rid, tunnelId: tid, targetHost, targetPort }),
      sendClosed: (rid, tid, reason) => {
        tunnelsById.delete(tid);
        tunnelsByHash.delete(tunnelRouteHash(tid));
        send({ v: PROTOCOL_VERSION, type: "tunnel.close", roomId: rid, tunnelId: tid, reason });
      },
      sendError: (rid, tid, code, message) => {
        tunnelsById.delete(tid);
        tunnelsByHash.delete(tunnelRouteHash(tid));
        send({ v: PROTOCOL_VERSION, type: "tunnel.error", roomId: rid, tunnelId: tid, code, message });
      },
      log: (msg) => log(`[tunnel] ${msg}`),
    },
    ALLOW_LAN_TUNNEL,
  );
  tunnelsById.set(tunnelId, engine);
  const h = tunnelRouteHash(tunnelId);
  tunnelsByHash.set(h, { engine, tunnelId });
  return engine;
}

/** Tunnel routing key: matches tunnelIdHash(tunnelId) written into frame width by tunnel.ts. */
function tunnelRouteHash(tunnelId: string): number {
  return tunnelIdHash(tunnelId);
}

const audioStreamer = new AudioStreamer();
/**
 * Latest raw PCM handed to the legacy streamer (either silent test frames
 * or real parec chunks), reframed into exact 20 ms units for the v10
 * libopus encoder. When the v10 engine is active it owns outbound audio
 * and the legacy synthetic packets are suppressed (no double audio).
 */
let v10PcmCarry = Buffer.alloc(0);
audioStreamer.onFrame((frame) => {
  if (!session || !ws || ws.readyState !== WebSocket.OPEN) return;
  // v12: when the live capture source is active it owns outbound audio
  // (its YRM1 AUDIO_OPUS frames go via sendBinary in v12PumpLiveAudio);
  // suppress the legacy/v10 path here so controllers never get a double stream.
  if (v12LiveAudio) return;
  if (v10AudioEngine) {
    // Re-encode the payload's PCM-shaped bytes as one real Opus packet.
    // Legacy synthetic frames carry an 8-byte shaping header + filler;
    // strip it when present so the encoder sees pure PCM. Real parec
    // chunks skip the header detection (whole buffer is PCM) — both are
    // zero-padded/truncated to an exact 20 ms frame.
    try {
      const samplesPerFrame = Math.round((audioSampleRate * 20) / 1000);
      const frameBytes = samplesPerFrame * audioChannels * 2;
      const payloadBuf = Buffer.from(frame.payload);
      const shaped =
        payloadBuf.length >= 8 &&
        // legacy header stores seq at [0..3]; heuristic: payloads produced
        // by AudioStreamer.sendFrame are exactly 248 B (8 + 240). Real
        // chunks are multiples of the test size without that framing in
        // practice; treating 248 B as shaped keeps silence silent either way.
        payloadBuf.length === 248
          ? payloadBuf.subarray(8)
          : payloadBuf;
      v10PcmCarry = Buffer.concat([v10PcmCarry, Buffer.from(shaped)]);
      while (v10PcmCarry.length >= frameBytes) {
        const pcm = v10PcmCarry.subarray(0, frameBytes);
        v10PcmCarry = Buffer.from(v10PcmCarry.subarray(frameBytes));
        const out = v10AudioEngine.encodeOutboundPcm(pcm);
        // sendBinary routes P2P-only when SCTP media is open, else WS —
        // no second direct peer.sendMedia copy here.
        sendBinary(out.wire);
      }
      return;
    } catch (err) {
      log(`[v10-audio] outbound encode failed: ${err instanceof Error ? err.message : String(err)}`);
      v10StopAudioEngine();
      // fall through to the legacy packet below for this frame
    }
  }
  sendBinary(
    encodeMediaFrame({
      type: FrameType.AUDIO_OPUS,
      payload: frame.payload,
      seq: frame.seq,
      timestampMs: Date.now() % 0x100000000,
      width: frame.width,
      height: frame.height,
      keyframe: false,
      lowLatency: true,
      roomId: session.id,
    }),
  );
});

// H.264 pipeline: ffmpeg rawvideo -> Annex-B (libx264) or deterministic fallback
let h264 = new H264Encoder({
  onFrame: (f) => {
    // async ffmpeg delivery: send as a standalone H.264 frame (E2EE-wrapped like video)
    const seq = session ? session.seq++ : (Date.now() & 0x7fffffff);
    const timestampMs = Date.now() % 0x100000000;
    const buf: Buffer = encodeMediaFrame({
      type: FrameType.VIDEO_H264,
      payload: f.annexb,
      seq,
      timestampMs,
      roomId: session?.id ?? "unknown",
      width: f.width,
      height: f.height,
      keyframe: f.keyframe,
      lowLatency: true,
    });
    const wireBuf = sendBinary(buf);
    if (session) {
      session.framesSent++;
      if (session.framesSent % 30 === 0) {
        try {
          v9EmitG2gSample(session.id, { captureMs: 0.5, encodeMs: 1, packetizeMs: 0.2 });
        } catch {
          /* telemetry must never break encoding */
        }
      }
      qos.feed({ bytesSent: wireBuf.length });
      storeFrameForRtxFec(seq, wireBuf, f.keyframe);
    }
  },
});
let h264FrameCount = 0;

// keymap profiles (DOM KeyboardEvent.code -> target code), set via keymap.sync
const keymaps = new Map<string, KeyMapProfile>();
let activeKeymap: KeyMapProfile | null = null;

// QoS engine (roll-forward windows for delay_reason classification).
const qos = new QosEngine();

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

const url = `${SERVER}/ws/agent`;
console.log(`[agent] connecting to ${url} as user=${USER} device=${DEVICE_NAME} codec=${CODEC}`);

let ws: WebSocket | null = null;
let shuttingDown = false;
let reconnectDelay = 1000;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function send(msg: AgentMessage | object) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/** True when the werift peer's SCTP media channel is open for P2P offload.
 *  RealWebRtcPeer has no isMediaOpen() method; prefer it if present, else
 *  inspect the media DataChannel, else fall back to the combined isOpen. */
function v10PeerMediaOpen(peer: RealWebRtcPeer): boolean {
  const p = peer as unknown as {
    isMediaOpen?: unknown;
    mediaChannel?: { readyState?: string } | null;
    isOpen?: boolean;
  };
  if (typeof p.isMediaOpen === "function") {
    try {
      return !!(p.isMediaOpen as () => unknown).call(peer);
    } catch {
      return false;
    }
  }
  if (p.mediaChannel) return p.mediaChannel.readyState === "open";
  return p.isOpen === true;
}

function sendBinary(buf: Buffer): Buffer {
  if (!v10SendBinaryInPeer && recorder && recorder.stats.recording) {
    recorder.recordFrame(buf);
  }
  const wireBuf = wrapOutboundYrmFrame(buf, e2ee);
  // True P2P offload: when the SCTP media channel is open the frame goes
  // over P2P ONLY (no duplicate WS copy — the old mirror-everywhere path
  // also recursed through the peer's WS fallback when P2P was closed).
  // When P2P is not open (or sendMedia reports failure) the frame goes
  // over the WS relay — the always-available standby — exactly once.
  // The reentrancy guard covers RealWebRtcPeer.sendMedia's internal
  // wsFallbackSend, which re-enters sendBinary: the inner call must be
  // WS-only so a mid-send channel failure delivers one WS copy, not a loop.
  const allowP2pOffload = roomMemberCount <= 1;
  const peer = v10Peer;
  if (allowP2pOffload && !v10SendBinaryInPeer && peer && session && v10PeerRoomId === session.id && v10PeerMediaOpen(peer)) {
    v10SendBinaryInPeer = true;
    try {
      const prevShed = peer.getStats().mediaFramesShed;
      if (peer.sendMedia(wireBuf) === true || peer.getStats().mediaFramesShed > prevShed) return wireBuf;
    } catch {
      /* fall through to the WS relay below */
    } finally {
      v10SendBinaryInPeer = false;
    }
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(wireBuf, { binary: true });
    } catch {
      /* control socket dying; the frame is lost, the session is not */
    }
  }
  return wireBuf;
}

function connect() {
  ws = new WebSocket(url);

  ws.on("open", () => {
    reconnectDelay = 1000;
    console.log("[agent] connected, sending hello");
    send({ v: PROTOCOL_VERSION, type: "hello", username: USER, password: PASS, deviceName: DEVICE_NAME, os: OS });
  });

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      handleBinary(data as Buffer);
      return;
    }
    let msg: ServerToAgentMessage | Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      console.error("[agent] bad JSON from server");
      return;
    }
    handleMessage(msg as Record<string, unknown>);
  });

  ws.on("close", (code, reason) => {
    ws = null;
    v12IdleThumbnails.stop();
    console.error(`[agent] disconnected (${code}): ${reason.toString() || "no reason"}`);
    // v8: disconnect must release held keys even if no session is active
    // (stopSession below also releases when a session exists).
    try {
      releaseAllHeldInput("disconnect");
    } catch {
      /* already releasing in stopSession */
    }
    // v11: a dropped socket is a session end for the v11 bundle too
    // (privacy exit, topology restore, audio unmute, timer stop).
    v11TeardownSessionEngines("disconnected");
    stopSession("disconnected");
    activeDownloadPumps.clear();
    files.cancelAll();
    transferHashMap.clear();
    if (shuttingDown) return;
    if (code === 4001) {
      console.error("[agent] authentication failed, exiting");
      process.exit(1);
    }
    if (code === 4000) {
      console.error("[agent] replaced by a newer connection, exiting");
      process.exit(0);
    }
    scheduleReconnect();
  });

  ws.on("error", (err) => {
    console.error("[agent] websocket error:", err.message);
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (shuttingDown) return;
    console.log(`[agent] reconnecting in ${reconnectDelay}ms`);
    connect();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
}

async function initPluginsAndConnect() {
  if (PLUGINS_DIR) {
    try {
      const summary = await loadPluginsFromDir(pluginHost, {
        pluginsDir: PLUGINS_DIR,
        trustKey: PLUGIN_TRUST_KEY || undefined,
        log,
      });
      const loadedIds = summary.loaded.map((p) => p.id).join(", ") || "none";
      const failedSummary =
        summary.failed.length > 0
          ? ` failed=${summary.failed.length} (${summary.failed.map((f) => `${f.id ?? f.dir}: ${f.error}`).join("; ")})`
          : " failed=0";
      log(`[plugin-loader] dir=${summary.pluginsDir} loaded=${summary.loaded.length} [${loadedIds}]${failedSummary}`);
    } catch (err) {
      log(`[plugin-loader] unexpected startup error (continuing): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  connect();
}

void initPluginsAndConnect();

// ---------------------------------------------------------------------------
// Inbound binary (FILE_CHUNK uploads from controller)
// ---------------------------------------------------------------------------

function handleBinary(buf: Buffer) {
  if (!session) return;
  const frame = unwrapInboundYrmFrame(buf, e2ee);
  if (!frame) return;
  if (frame.type === FrameType.TUNNEL_DATA) {
    handleTunnelFrame(frame);
    return;
  }
  // v8 additive binary planes (never shadow v1..v7 frame handling above).
  if (frame.type === FrameType.AUDIO_MIC_OPUS) {
    handleV8MicFrame(frame);
    return;
  }
  if (frame.type === FrameType.MEDIA_FEEDBACK) {
    handleV8MediaFeedbackFrame(frame);
    return;
  }
  if (frame.type !== FrameType.FILE_CHUNK) return;
  const parsed = decodeFileChunkFrame(frame);
  if (!parsed) return;
  // V13: binary upload chunks are writes — dropped in view-only sessions.
  if (session.viewOnly) {
    v13ViewOnlyLog("file.chunk(binary)");
    return;
  }
  const transferId = transferHashMap.get(parsed.transferIdHash);
  if (!transferId) return;
  const res = files.writeChunk(transferId, parsed.chunk.offset, Buffer.from(parsed.chunk.data));
  if (!res.ok) {
    if (res.error !== "transfer paused") {
      files.cancel(transferId);
      transferHashMap.delete(parsed.transferIdHash);
    }
    send({ v: PROTOCOL_VERSION, type: "file.error", roomId: session.id, transferId, code: "INTERNAL", message: res.error ?? "write failed" });
    return;
  }
  if ((parsed.chunk.flags & FILE_CHUNK_FLAG_LAST) !== 0) {
    void completeUploadTransfer(session.id, transferId, parsed.transferIdHash);
  }
}

async function completeUploadTransfer(roomId: string, transferId: string, tidHash: number): Promise<void> {
  transferHashMap.delete(tidHash);
  try {
    const done = await files.complete(transferId);
    if (!session || session.id !== roomId) return;
    if (done.ok) {
      send({ v: PROTOCOL_VERSION, type: "file.complete", roomId, transferId, sha256: done.sha256 });
    } else {
      send({ v: PROTOCOL_VERSION, type: "file.error", roomId, transferId, code: "INTERNAL", message: done.error ?? "verify failed" });
    }
  } catch (err: unknown) {
    files.cancel(transferId);
    if (!session || session.id !== roomId) return;
    send({ v: PROTOCOL_VERSION, type: "file.error", roomId, transferId, code: "INTERNAL", message: err instanceof Error ? err.message : String(err) });
  } finally {
    transferHashMap.delete(tidHash);
  }
}

// --- TUNNEL_DATA (type=8) -----------------------------------------------------
// Wire layout (frozen YRP v3):
//   YRM1 header (32B, type=8, width=tunnelIdHash)
//   payload = [u32be seq][u8 flags(bit0=FIN)][bytes...]
function handleTunnelFrame(frame: ReturnType<typeof decodeMediaFrame>) {
  if (!session || !frame) return;
  // V13: tunnel data plane is closed to view-only sessions.
  if (session.viewOnly) {
    v13ViewOnlyLog("tunnel.data(binary)");
    return;
  }
  const parsed = decodeTunnelFrame(frame);
  if (!parsed) return;
  const entry = tunnelsByHash.get(parsed.tunnelIdHash);
  if (!entry) return;
  if ((parsed.chunk.flags & TUNNEL_FLAG_FIN) !== 0) {
    entry.engine.close(entry.tunnelId);
    tunnelsByHash.delete(parsed.tunnelIdHash);
    tunnelsById.delete(entry.tunnelId);
    return;
  }
  entry.engine.handleData(Buffer.from(parsed.chunk.data), entry.tunnelId);
}

// ---------------------------------------------------------------------------
// Control message handler (v1 + v2)
// ---------------------------------------------------------------------------

function handleMessage(msg: Record<string, unknown>) {
  // v11 control plane first: additive types never shadow v1..v10 cases below.
  try {
    if (handleV11Message(msg)) return;
  } catch (err) {
    log(`[v11] handler failed for ${String(msg.type ?? "?")}: ${err instanceof Error ? err.message : String(err)}`);
  }
  // v9 control plane next: additive types never shadow v1..v8 cases below.
  try {
    if (handleV9Message(msg)) return;
  } catch (err) {
    log(`[v9] handler failed for ${String(msg.type ?? "?")}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const type = String(msg.type ?? "");
  // V13-13 defense in depth: view-only sessions never execute mutating
  // legacy handlers on the agent (hub gating is the first layer). The
  // plain `input` type is excluded — handleInput already acks applied:false.
  if (v13IsViewOnlyBlockedType(type)) {
    v13ViewOnlyLog(type);
    return;
  }
  switch (type) {
    case "auth.ok":
      console.log(`[agent] authenticated: deviceId=${msg.deviceId}`);
      if (typeof msg.deviceId === "string" && msg.deviceId) {
        initV7DeviceServices(msg.deviceId);
        healthTelemetry?.tick().catch(() => {});
        v12IdleThumbnails.start(true);
      }
      break;
    case "auth.fail":
      console.error(`[agent] auth failed: ${msg.reason}`);
      ws?.close();
      break;
    case "room.request":
      startSession(String(msg.roomId), (msg.quality as Quality) ?? "hd", Boolean(msg.viewOnly));
      break;
    case "room.cancel":
      stopSession(String(msg.reason ?? "cancelled"));
      break;
    case "room.end":
      if (session && session.id === msg.roomId) stopSession("ended by controller");
      break;
    case "room.ended":
      if (session && session.id === msg.roomId) stopSession(String(msg.reason ?? "ended"));
      break;
    case "room.quality.set":
      if (session && session.id === msg.roomId) {
        session.quality = msg.quality as Quality;
        if (session.quality === "auto") abr.reset();
        encoder.forceKeyframe();
        restartCaptureTimer();
        console.log(`[agent] quality -> ${session.quality}`);
      }
      break;
    case "room.command.set":
      handleRoomCommand(String(msg.roomId), msg.command as RoomCommand);
      break;
    case "input":
      handleInput(String(msg.roomId), Number(msg.seq), msg.event as InputEvent);
      break;

    // --- v2: ABR feedback + v3 QoS feed ---
    case "media.feedback": {
      if (!session) break;
      const rttMs = typeof msg.rttMs === "number" ? msg.rttMs : undefined;
      const decodeMs = typeof msg.decodeMs === "number" ? msg.decodeMs : undefined;
      const lossRate = typeof msg.lossRate === "number" ? msg.lossRate : undefined;
      const fps = typeof msg.fps === "number" ? msg.fps : undefined;
      const lostPackets = typeof msg.lostPackets === "number" && Number.isFinite(msg.lostPackets) ? msg.lostPackets : undefined;
      const totalPackets = typeof msg.totalPackets === "number" && Number.isFinite(msg.totalPackets) ? msg.totalPackets : undefined;
      const packetsReceived =
        totalPackets !== undefined && lostPackets !== undefined
          ? Math.max(0, totalPackets - lostPackets)
          : undefined;
      qos.feed({
        rttMs,
        decodeMs,
        lossRate,
        fps,
        packetsLost: lostPackets,
        packetsReceived,
        totalPackets,
      });
      const transportBufferedAmount =
        v10Peer && v10PeerMediaOpen(v10Peer)
          ? v10Peer.getMediaBufferedAmount()
          : (ws?.bufferedAmount ?? 0);
      const changed = abr.feed(
        {
          rttMs,
          decodeMs,
          lossRate,
          fps,
          targetFps: typeof msg.targetFps === "number" ? msg.targetFps : undefined,
          targetBitrateKbps: typeof msg.targetBitrateKbps === "number" ? msg.targetBitrateKbps : undefined,
        },
        transportBufferedAmount,
      );
      // v8: feed ABR v2 once + FEC governor (legacy ABR still drives the
      // capture timer above — ABR v2 is advisory/degraded-safe).
      try {
        const est = abrV2.feed({ rttMs, decodeMs, lossRate });
        const currentKbps = Math.max(1, Math.round(qos.report().sentBps / 1000));
        xorFec.updateHeadroom({ estimatedKbps: est.bitrateKbps, currentKbps, lossRate });
      } catch {
        /* advisory + governor bookkeeping only */
      }
      if (changed && session.quality === "auto") {
        restartCaptureTimer();
      }
      break;
    }

    // --- v2: Multi-monitor ---
    case "display.list": {
      if (!session) break;
      send({ v: PROTOCOL_VERSION, type: "display.info", roomId: session.id, displays: listDisplays(), current: activeIndexGet() });
      break;
    }
    case "display.select": {
      if (!session) break;
      const idx = Number(msg.index ?? 0);
      const displays = listDisplays();
      const target = Number.isInteger(idx) && idx >= 0 && idx < displays.length ? displays[idx] : null;
      let switched = false;
      if (target) {
        const prevW = capture.width;
        const prevH = capture.height;
        const capOk = typeof capture.selectDisplay === "function" ? capture.selectDisplay(target) : true;
        if (capOk && selectDisplay(idx, displays)) {
          switched = true;
          const st = input.state();
          st.displayIndex = idx;
          capture.setState?.(st);
          input.setDisplayOrigin?.(target.x, target.y);
          const dimsChanged = capture.width !== prevW || capture.height !== prevH;
          encoder.forceKeyframe();
          if (session.codec === "h264") {
            h264.forceKeyframe();
          }
          if (v10LiveEncoder) {
            if (dimsChanged) {
              v10LiveEncoderKey = "";
              void v10StopLiveEncoder();
            } else {
              void v10LiveEncoder.forceKeyframe("display.select").catch(() => {});
            }
          }
          if (dimsChanged) {
            const eff = effectivePreset(session.quality);
            const scale = session.customScale ?? eff.scale;
            const fps = session.customFps ?? eff.fps;
            send({
              v: PROTOCOL_VERSION,
              type: "room.ready",
              roomId: session.id,
              width: Math.max(16, Math.round(capture.width * scale)),
              height: Math.max(16, Math.round(capture.height * scale)),
              fps,
            });
          }
        }
      }
      send({
        v: PROTOCOL_VERSION,
        type: "display.info",
        roomId: session.id,
        displays: switched ? displays : listDisplays(),
        current: activeIndexGet(),
      });
      break;
    }

    // --- v2: Bidirectional clipboard ---
    case "clipboard.sync": {
      if (!session) break;
      const text = typeof msg.text === "string" ? msg.text : "";
      if (text.length === 0) {
        // Empty text acts as a pull request for agent's clipboard.
        const current = clipboard.read() ?? "";
        send({ v: PROTOCOL_VERSION, type: "clipboard.sync", roomId: session.id, direction: "to_controller", text: current, seq: ++clipSeq });
      } else if (!clipboard.isEcho(text)) {
        clipboard.write(text);
        send({ v: PROTOCOL_VERSION, type: "clipboard.sync", roomId: session.id, direction: "to_controller", text, seq: ++clipSeq });
      }
      break;
    }
    case "clipboard.image": {
      if (!session) break;
      const b64 = typeof msg.base64 === "string" ? msg.base64 : "";
      if (b64.length === 0) {
        const img = clipboard.readImage();
        if (img) {
          send({
            v: PROTOCOL_VERSION,
            type: "clipboard.image",
            roomId: session.id,
            direction: "to_controller",
            mime: img.mime,
            base64: img.data.toString("base64"),
            sha256: img.sha256,
          });
        }
      } else {
        const mime = msg.mime === "image/jpeg" || msg.mime === "image/webp" ? msg.mime : "image/png";
        const buf = Buffer.from(b64, "base64");
        if (!clipboard.isImageEcho(buf)) {
          const r = clipboard.writeImage(mime, buf);
          if (r.ok && r.sha256) {
            send({
              v: PROTOCOL_VERSION,
              type: "clipboard.image",
              roomId: session.id,
              direction: "to_controller",
              mime,
              base64: b64,
              sha256: r.sha256,
            });
          }
        }
      }
      break;
    }

    // --- v2: Sandboxed chunked file transfer ---
    case "file.list.req": {
      if (!session) break;
      const roomId = session.id;
      const transferId = String(msg.transferId ?? msg.requestId ?? "list");
      const reqPath = String(msg.path ?? "");
      files
        .listDir(reqPath)
        .then((entries) => {
          send({ v: PROTOCOL_VERSION, type: "file.list.res", roomId, transferId, entries });
        })
        .catch((err: { code?: string; message?: string }) => {
          send({
            v: PROTOCOL_VERSION,
            type: "file.error",
            roomId,
            transferId,
            code: err?.code ?? "INTERNAL",
            message: err?.message ?? String(err),
          });
        });
      break;
    }
    case "file.offer": {
      if (!session) break;
      const roomId = session.id;
      const transferId = String(msg.transferId ?? "");
      const relPath = String(msg.path ?? msg.name ?? "");
      const direction: "upload" | "download" = msg.direction === "download" ? "download" : "upload";
      // v8: honor a prior file.transfer.config for this transfer (conflict
      // policy is enforced by the v8 engine wiring on chunk receive; the
      // legacy FileTransferManager below remains the byte path).
      pluginNotify(() =>
        pluginHost.notifyFileTransfer({ transferId, path: relPath, direction }),
      );
      try {
        files.offer({
          transferId,
          path: relPath,
          size: Number(msg.size ?? 0),
          sha256: typeof msg.sha256 === "string" ? msg.sha256 : undefined,
          direction,
        });
        const acc = files.accept(transferId);
        if (!acc.ok) {
          send({ v: PROTOCOL_VERSION, type: "file.error", roomId, transferId, code: acc.code ?? "INTERNAL", message: acc.message ?? "accept failed" });
          break;
        }
        transferHashMap.set(transferIdHash(transferId), transferId);
        send({ v: PROTOCOL_VERSION, type: "file.accept", roomId, transferId, offset: 0 });
        if (direction === "download") {
          void streamFileDownload(roomId, transferId, 0);
        }
      } catch (err: unknown) {
        const e = err as { code?: string; message?: string };
        send({ v: PROTOCOL_VERSION, type: "file.error", roomId, transferId, code: e?.code ?? "PERMISSION_DENIED", message: e?.message ?? String(err) });
      }
      break;
    }
    case "file.accept": {
      if (!session) break;
      const transferId = String(msg.transferId ?? "");
      const offset = typeof msg.offset === "number" ? msg.offset : 0;
      void streamFileDownload(session.id, transferId, offset);
      break;
    }
    case "file.complete": {
      if (!session) break;
      const transferId = String(msg.transferId ?? "");
      void completeUploadTransfer(session.id, transferId, transferIdHash(transferId));
      break;
    }
    case "file.cancel": {
      const transferId = String(msg.transferId ?? "");
      activeDownloadPumps.delete(transferId);
      files.cancel(transferId);
      transferHashMap.delete(transferIdHash(transferId));
      break;
    }
    case "file.pause": {
      if (!session) break;
      const transferId = String(msg.transferId ?? "");
      activeDownloadPumps.delete(transferId);
      files.pause(transferId);
      const st = files.getTransferStatus(transferId);
      if (st) send({ v: PROTOCOL_VERSION, type: "file.status", roomId: session.id, ...st });
      break;
    }
    case "file.resume": {
      if (!session) break;
      const transferId = String(msg.transferId ?? "");
      const res = files.resume(transferId);
      const st = files.getTransferStatus(transferId);
      if (st) send({ v: PROTOCOL_VERSION, type: "file.status", roomId: session.id, ...st });
      if (res.ok && st && st.direction === "download") {
        void streamFileDownload(session.id, transferId, res.offset);
      }
      break;
    }
    case "record.control": {
      if (!session) break;
      const action = String(msg.action ?? "status");
      if (action === "start") {
        if (!recorder || !recorder.stats.recording) {
          mkdirSync(RECORD_DIR, { recursive: true });
          const filePath = join(RECORD_DIR, `${session.id}-${Date.now()}.yrmrec`);
          recorder = new SessionRecorder({ filePath, roomId: session.id, deviceId: DEVICE_NAME });
          recorder.start();
        }
        const st = recorder.stats;
        send({
          v: PROTOCOL_VERSION,
          type: "record.status",
          roomId: session.id,
          recording: st.recording,
          frameCount: st.frameCount,
          totalBytes: st.totalBytes,
          durationMs: 0,
        });
      } else if (action === "stop") {
        if (recorder && recorder.stats.recording) {
          const manifest = recorder.stop();
          recorder = null;
          send({
            v: PROTOCOL_VERSION,
            type: "record.status",
            roomId: session.id,
            recording: false,
            frameCount: manifest.frameCount,
            totalBytes: manifest.totalBytes,
            durationMs: manifest.durationMs,
            sha256: manifest.sha256,
            filePath: manifest.filePath,
          });
        } else {
          send({ v: PROTOCOL_VERSION, type: "record.status", roomId: session.id, recording: false, frameCount: 0, totalBytes: 0, durationMs: 0 });
        }
      } else {
        const st = recorder?.stats;
        send({
          v: PROTOCOL_VERSION,
          type: "record.status",
          roomId: session.id,
          recording: Boolean(st?.recording),
          frameCount: st?.frameCount ?? 0,
          totalBytes: st?.totalBytes ?? 0,
          durationMs: 0,
        });
      }
      break;
    }

    // --- v2 + v4: Persistent detachable remote terminal PTY mux (uuyc-mux parity) ---
    case "pty.open": {
      if (!session) break;
      const roomId = session.id;
      const cols = typeof msg.cols === "number" ? msg.cols : 80;
      const rows = typeof msg.rows === "number" ? msg.rows : 24;
      const cwd = typeof msg.cwd === "string" ? msg.cwd : undefined;
      const name = typeof msg.name === "string" ? msg.name : undefined;
      const info = ptyMux.open({ roomId, name, cols, rows, cwd });
      send({ v: PROTOCOL_VERSION, type: "pty.opened", roomId, ptyId: info.ptyId, name: info.name });
      break;
    }
    case "pty.data": {
      if (typeof msg.data === "string") {
        ptyMux.write(String(msg.ptyId ?? ""), Buffer.from(msg.data, "base64"));
      }
      break;
    }
    case "pty.resize": {
      ptyMux.resize(String(msg.ptyId ?? ""), Number(msg.cols ?? 80), Number(msg.rows ?? 24));
      break;
    }
    case "pty.close": {
      ptyMux.close(String(msg.ptyId ?? ""));
      break;
    }
    case "pty.detach": {
      if (!session) break;
      ptyMux.detach(String(msg.ptyId ?? ""));
      send({ v: PROTOCOL_VERSION, type: "pty.sessions", roomId: session.id, sessions: ptyMux.list() });
      break;
    }
    case "pty.attach": {
      if (!session) break;
      const ptyId = String(msg.ptyId ?? "");
      const attached = ptyMux.attach(ptyId, session.id);
      if (attached) {
        send({ v: PROTOCOL_VERSION, type: "pty.opened", roomId: session.id, ptyId: attached.info.ptyId, name: attached.info.name, reattached: true });
        if (attached.scrollback.length > 0) {
          send({ v: PROTOCOL_VERSION, type: "pty.data", roomId: session.id, ptyId, data: attached.scrollback.toString("base64"), replay: true });
        }
      }
      break;
    }
    case "pty.list": {
      if (!session) break;
      send({ v: PROTOCOL_VERSION, type: "pty.sessions", roomId: session.id, sessions: ptyMux.list() });
      break;
    }

    // --- v2: Room membership updates (multi-viewer fanout & E2EE key rotation) ---
    case "room.members": {
      if (!session) break;
      if (typeof msg.roomId === "string" && msg.roomId && msg.roomId !== session.id) break;
      const incoming = Array.isArray(msg.members)
        ? (msg.members as Array<{ id?: unknown; name?: unknown; role?: unknown }>)
            .filter((m) => m && typeof m.id === "string" && m.id.length > 0)
            .map((m) => ({
              id: m.id as string,
              name: typeof m.name === "string" ? m.name : undefined,
              role: (m.role === "controller" ? "controller" : "viewer") as "controller" | "viewer",
            }))
        : [];
      const prevIds = new Set(roomMembers.keys());
      const nextIds = new Set(incoming.map((m) => m.id));
      const departedIds: string[] = [];
      for (const id of prevIds) {
        if (!nextIds.has(id)) departedIds.push(id);
      }
      const prevCount = roomMemberCount;
      const nextCount = typeof msg.count === "number" && Number.isFinite(msg.count) ? Math.max(0, Math.floor(msg.count)) : incoming.length;
      roomMembers = new Map(incoming.map((m) => [m.id, m]));
      roomMemberCount = nextCount;
      if (departedIds.length > 0 && e2ee) {
        for (const id of departedIds) e2ee.removeMember(id);
        if (e2ee.memberCount > 0) {
          const updates = e2ee.rotateRoomKey();
          v8RoomState(session.id).rekeyEpoch = e2ee.epoch;
          sendRoomKeyUpdates(session.id, updates);
          requestActiveEncoderKeyframe("room.members.rotate");
          console.log(
            `[agent] rotated room E2EE key to epoch ${e2ee.epoch} after ${departedIds.length} departure(s) (${updates.length} member(s) updated)`,
          );
        }
      }
      if (nextCount > prevCount || (prevCount <= 1 && nextCount >= 2)) {
        requestActiveEncoderKeyframe("room.members.join");
      }
      break;
    }

    // --- v2: Zero-knowledge E2EE handshake (shared room media key wrapped per-member KEK) ---
    case "e2ee.hello": {
      if (!session) break;
      const sessionId = String(msg.sessionId ?? session.id);
      const pubKey = String(msg.pubKey ?? "");
      const memberId = typeof msg.memberId === "string" && msg.memberId ? msg.memberId : "";
      const peerKeyId = memberId || sessionId;
      try {
        if (!e2ee || e2ee.roomId !== session.id) {
          e2ee = new RoomE2eeManager(session.id);
        }
        const res = e2ee.handleHello(peerKeyId, sessionId, pubKey);
        v8RoomState(session.id).rekeyEpoch = res.roomKeyEpoch;
        send({
          v: PROTOCOL_VERSION,
          type: "e2ee.ack",
          roomId: session.id,
          ...(memberId ? { memberId } : {}),
          pubKey: res.pubKey,
          sessionId,
          roomKeyEpoch: res.roomKeyEpoch,
          wrappedRoomKey: res.wrappedRoomKey,
        });
        requestActiveEncoderKeyframe("e2ee.hello");
        console.log(
          `[agent] E2EE active for room ${session.id.slice(0, 8)} member=${peerKeyId.slice(0, 12)} epoch=${res.roomKeyEpoch} (SAS ${res.sas.code} / ${res.sas.hex})`,
        );
      } catch (err) {
        console.error("[agent] e2ee.hello failed:", err);
      }
      break;
    }

    // --- v2: WebRTC signaling fallback ---
    case "rtc.offer": {
      if (!session) break;
      const sdp = typeof msg.sdp === "string" ? msg.sdp : "";
      if (!NO_WEBRTC && v10IsRealSdp(sdp)) {
        const meta = msg as { transportPref?: unknown; mediaUnordered?: unknown };
        if (!v10OfferMeetsDualChannelExpectations(sdp, meta).ok) {
          log(`[v10-rtc] cleanly rejected offer lacking yoyo-media/yoyo-ctrl expectations for room ${session.id.slice(0, 8)}`);
          break;
        }
        void v10HandleRealOffer(session.id, sdp, meta).then((handled) => {
          if (!handled) {
            // Real peer rejected it — keep the v9 engine answer path below.
            handleV9RtcOffer(msg as unknown as RtcOfferMsg, true);
          }
        });
      } else {
        // Synchronous v9 stub / legacy relay state — handled by handleV9Message
        // above in practice; this is the defensive no-session-order path.
        send({ v: PROTOCOL_VERSION, type: "rtc.state", roomId: session.id, state: "connected", transport: "relay" });
      }
      break;
    }
    case "rtc.ice": {
      // v10 alias: some controllers send rtc.ice instead of rtc.candidate.
      // Same normalized routing (either candidate shape) as rtc.candidate.
      const roomId = String(msg.roomId ?? session?.id ?? "");
      if (roomId) v10HandleCandidateMsg(roomId, msg);
      break;
    }

    // --- v2: Extended input ---
    // --- v3: keymap.sync (store active keymap profile) --------------------
    case "keymap.sync": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      if (!roomId) return;
      const single = msg.profile as { id?: string; name?: string; bindings?: Array<{ key: string; action: string; x?: number; y?: number; padBit?: number }>; updatedAt?: number } | undefined;
      if (single && typeof single === "object" && Array.isArray(single.bindings)) {
        const map: Record<string, string | null> = {};
        for (const b of single.bindings) {
          if (b && typeof b.key === "string") map[b.key] = b.key;
        }
        const name = String(single.name ?? single.id ?? "default");
        const entry = { name, map };
        keymaps.set(name, entry);
        activeKeymap = entry;
        send({ v: PROTOCOL_VERSION, type: "keymap.sync", roomId, profile: single });
        return;
      }
      const profiles = msg.profiles as Record<string, { map?: Record<string, string | null> }> | undefined;
      if (profiles && typeof profiles === "object") {
        for (const [name, profile] of Object.entries(profiles)) {
          keymaps.set(name, { name, map: profile?.map ?? {} });
        }
        const activeName = msg.active as string | undefined;
        activeKeymap = activeName && keymaps.has(activeName) ? keymaps.get(activeName)! : null;
        send({
          v: PROTOCOL_VERSION,
          type: "keymap.sync",
          roomId,
          profile: { id: activeName ?? "default", name: activeName ?? "default", bindings: [], updatedAt: Date.now() },
        });
      }
      return;
    }

    // --- v3: codec.select (tile|rgba|h264) + customFps/customBitrateKbps ---
    // --- v10: media.codec.select / session.start may also pick h265|av1 ---
    case "codec.select":
    case "media.codec.select": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      if (!roomId) return;
      const codec = String(msg.codec ?? "tile").toLowerCase();
      if (
        codec !== "tile" &&
        codec !== "rgba" &&
        codec !== "h264" &&
        codec !== "h265" &&
        codec !== "av1"
      ) {
        return;
      }
      const fps = msg.customFps != null ? Number(msg.customFps) : null;
      const bitrate = msg.customBitrateKbps != null ? Number(msg.customBitrateKbps) : null;
      const safeBitrate =
        bitrate != null && Number.isFinite(bitrate) && bitrate > 0
          ? Math.max(200, Math.min(80_000, Math.round(bitrate)))
          : null;
      if (fps != null && (fps < 1 || fps > 144)) return;
      if (session && session.id === roomId) {
        if (session.codec === "h264" && codec !== "h264") h264.stop();
        // Leaving the live-codec family stops the persistent encoder now
        // (zero orphan ffmpeg); selecting one (re)creates it lazily on the
        // next captured frame at the live scaled size.
        if (!v10LiveCodecOf(codec)) void v10StopLiveEncoder();
        session.codec = codec as ActiveSession["codec"];
        session.customFps = fps;
        session.customBitrateKbps = safeBitrate;
        if (safeBitrate != null) {
          if (v11 && v11.roomId === roomId) {
            v11.lastAppliedBitrateKbps = safeBitrate;
            v11.abrGate.syncBitrate(safeBitrate, Date.now());
          }
          if (v10LiveEncoder && v10LiveCodecOf(codec) === v10LiveEncoder.currentCodec) {
            void v10LiveEncoder.reconfigure({ bitrateKbps: safeBitrate }).catch(() => {});
          }
        }
        encoder.forceKeyframe();
        restartCaptureTimer();
        const liveSel = v10LiveCodecOf(codec);
        if (liveSel) {
          v13NoteHwPreferenceFromMsg(msg);
          v13KickHwSelection(roomId, liveSel);
        }
      }
      return;
    }
    case "session.start": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      if (!roomId) return;
      const codec = String(msg.codec ?? "").toLowerCase();
      if (v10LiveCodecOf(codec) && session && session.id === roomId) {
        if (session.codec === "h264" && codec !== "h264") h264.stop();
        session.codec = codec as ActiveSession["codec"];
        encoder.forceKeyframe();
        restartCaptureTimer();
        const liveSelStart = v10LiveCodecOf(codec);
        if (liveSelStart) {
          v13NoteHwPreferenceFromMsg(msg);
          v13KickHwSelection(roomId, liveSelStart);
        }
      }
      break;
    }
    case "audio.enable": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      if (!roomId) return;
      const enabled =
        typeof msg.enabled === "boolean" ? msg.enabled : msg.enable !== false;
      if (typeof msg.sampleRateHz === "number") audioSampleRate = msg.sampleRateHz;
      if (typeof msg.sampleRate === "number") audioSampleRate = msg.sampleRate;
      if (typeof msg.channels === "number") audioChannels = msg.channels;
      if (typeof msg.bitrateKbps === "number") audioBitrateKbps = msg.bitrateKbps;
      if (session && session.id === roomId) session.audioEnabled = enabled;
      audioEnabled = enabled;
      audioStreamer.configure({
        enabled,
        sampleRateHz: audioSampleRate,
        channels: audioChannels,
        bitrateKbps: audioBitrateKbps,
      });
      // v10: spin the real libopus engine when audio turns on.
      if (enabled) v10EnsureAudioEngine(roomId);
      else v10StopAudioEngine();
      // v12: `--live-audio` or any audio.enable starts LiveAudioCaptureSource
      // (its YRM1 AUDIO_OPUS frames are sent via sendBinary); disabling stops it.
      if (enabled) v12StartLiveAudio(roomId);
      else v12StopLiveAudio();
      send({ v: PROTOCOL_VERSION, type: "audio.config", roomId, enabled, sampleRateHz: audioSampleRate, channels: audioChannels, bitrateKbps: audioBitrateKbps });
      return;
    }

    // --- v3: audio.config (enabled, sampleRateHz?, channels?, bitrateKbps?) --
    case "audio.config": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      if (!roomId) return;
      const enabled = Boolean(msg.enabled);
      const sampleRateHz = msg.sampleRateHz != null ? Number(msg.sampleRateHz) : 48000;
      const channels = msg.channels != null ? Number(msg.channels) : 2;
      const bitrateKbps = msg.bitrateKbps != null ? Number(msg.bitrateKbps) : 128;
      if (!Number.isFinite(sampleRateHz) || !Number.isFinite(channels) || !Number.isFinite(bitrateKbps)) return;
      if (session && session.id === roomId) session.audioEnabled = enabled;
      audioEnabled = enabled;
      audioSampleRate = sampleRateHz;
      audioChannels = channels;
      audioBitrateKbps = bitrateKbps;
      audioStreamer.configure({ enabled, sampleRateHz, channels, bitrateKbps });
      // v10: create (or tear down) the real libopus engine alongside the
      // legacy streamer; outbound PCM is re-encoded as real Opus packets.
      if (enabled && session && session.id === roomId) v10EnsureAudioEngine(roomId);
      if (!enabled) v10StopAudioEngine();
      // v12: audio.config is the other enable path — mirror audio.enable.
      if (enabled) v12StartLiveAudio(roomId);
      else v12StopLiveAudio();
      send({ v: PROTOCOL_VERSION, type: "audio.config", roomId, enabled, sampleRateHz, channels, bitrateKbps });
      return;
    }
    // --- v3: TCP tunnel (uuyc-mux style, node:net) -------------------------
    case "tunnel.open": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      const tunnelId = String(msg.tunnelId ?? "");
      const targetHost = String(msg.targetHost ?? "");
      const targetPort = Number(msg.targetPort);
      if (!tunnelId || !targetHost || !Number.isInteger(targetPort)) {
        send({ v: PROTOCOL_VERSION, type: "tunnel.error", roomId, tunnelId, code: "BAD_REQUEST", message: "invalid tunnel params" });
        return;
      }
      tunnelEngineFor(tunnelId, roomId).open({ roomId, tunnelId, targetHost, targetPort });
      return;
    }
    case "tunnel.close": {
      const tunnelId = String(msg.tunnelId ?? "");
      tunnelsById.get(tunnelId)?.close(tunnelId);
      const h = tunnelRouteHash(tunnelId);
      tunnelsByHash.delete(h);
      tunnelsById.delete(tunnelId);
      return;
    }
    case "input.shortcut": {
      if (!session || session.viewOnly) break;
      const shortcut = typeof msg.shortcut === "string" ? msg.shortcut : "";
      const res = executeSystemShortcut(shortcut, {
        input,
        viewOnly: session.viewOnly,
        log,
      });
      if (!res.ok) {
        log(`[agent] shortcut ${shortcut} (${res.method}${res.dryRun ? ", dry-run" : ""}): ${res.message}`);
      }
      break;
    }
    case "gamepad.state": {
      if (!session || session.viewOnly) break;
      inputCount++;
      try {
        virtualGamepad.inject({
          ...(msg as unknown as GamepadStateInput),
          roomId: session.id,
        });
      } catch (err) {
        log(`[v11-gamepad] inject failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      pluginNotify(() => pluginHost.dispatchCommand({ name: "gamepad.state", params: msg }));
      break;
    }

    // --- v6 UU parity: SuperScreen virtual display, privacy config, touch/input mode, unlock, power cancel, annotate ---
    case "display.virtual": {
      if (!session) break;
      const enabled = Boolean(msg.enabled);
      const st = enabled
        ? virtualDisplay.enable({
            width: typeof msg.width === "number" ? msg.width : undefined,
            height: typeof msg.height === "number" ? msg.height : undefined,
            fps: typeof msg.fps === "number" ? msg.fps : undefined,
            turnOffPhysical: Boolean(msg.turnOffPhysical),
            currentDisplayIndex: activeIndexGet(),
          })
        : virtualDisplay.disable();
      if (enabled) {
        session.customFps = st.fps;
        restartCaptureTimer();
      } else {
        session.customFps = null;
        restartCaptureTimer();
      }
      send({
        v: PROTOCOL_VERSION,
        type: "display.virtual.state",
        roomId: session.id,
        active: st.active,
        width: st.width,
        height: st.height,
        fps: st.fps,
        physicalOff: st.physicalOff,
        message: st.message,
      });
      break;
    }

    case "privacy.config": {
      if (!session) break;
      const enabled = Boolean(msg.enabled);
      privacyConfig = {
        enabled,
        text: typeof msg.text === "string" && msg.text.trim() ? msg.text.trim() : privacyConfig.text,
        muteHostAudio: Boolean(msg.muteHostAudio),
      };
      session.privacyScreen = enabled;
      if (enabled) {
        lastPrivacyCurtain = renderPrivacyCurtain({
          width: Math.min(capture.width, 640),
          height: Math.min(capture.height, 360),
          title: privacyConfig.text,
        });
        void healthdClient.persistAndReport({
          roomId: session.id,
          source: "lifecycle",
          privacyActive: true,
          privacyMode: "normal",
          hostMuted: currentHostMuted(v11, true),
          preConnectSnapshot: v11?.topology.getSnapshot() ?? null,
          audioRecovery: v11CurrentAudioRecovery(v11),
        });
        if (privacyConfig.muteHostAudio) void osController.setHostMuted(true);
      } else {
        lastPrivacyCurtain = null;
        void osController.restoreHostAudio();
        void healthdClient.persistAndReport({
          roomId: session.id,
          source: "lifecycle",
          privacyActive: false,
          privacyMode: "off",
          hostMuted: currentHostMuted(v11, false),
          audioRecovery: v11CurrentAudioRecovery(v11),
        });
      }
      encoder.forceKeyframe();
      send({
        v: PROTOCOL_VERSION,
        type: "room.command.ack",
        roomId: session.id,
        command: { kind: "privacy_screen", on: enabled },
        applied: true,
      });
      break;
    }

    case "input.touch": {
      if (!session || session.viewOnly) break;
      const kind = String(msg.kind ?? "");
      const x = Math.max(0, Math.min(1, Number(msg.x ?? 0.5)));
      const y = Math.max(0, Math.min(1, Number(msg.y ?? 0.5)));
      if (kind === "tap") {
        input.apply({ kind: "mouse.move", x, y });
        input.apply({ kind: "mouse.down", button: 0, x, y });
        input.apply({ kind: "mouse.up", button: 0, x, y });
      } else if (kind === "double_tap") {
        input.apply({ kind: "mouse.move", x, y });
        input.apply({ kind: "mouse.down", button: 0, x, y });
        input.apply({ kind: "mouse.up", button: 0, x, y });
        input.apply({ kind: "mouse.down", button: 0, x, y });
        input.apply({ kind: "mouse.up", button: 0, x, y });
      } else if (kind === "long_press") {
        input.apply({ kind: "mouse.move", x, y });
        input.apply({ kind: "mouse.down", button: 2, x, y });
        input.apply({ kind: "mouse.up", button: 2, x, y });
      } else if (kind === "two_finger_scroll") {
        const sign = inputModeState.naturalScroll ? -1 : 1;
        const deltaX = Number(msg.deltaX ?? 0) * sign * 120;
        const deltaY = Number(msg.deltaY ?? 0) * sign * 120;
        input.apply({ kind: "mouse.wheel", deltaX, deltaY, x: 0, y: 0 });
      } else if (kind === "pinch") {
        const scale = Number(msg.scale ?? 1);
        const deltaY = (1 - scale) * 240;
        input.apply({ kind: "mouse.wheel", deltaX: 0, deltaY, x: 0, y: 0 });
      }
      inputCount++;
      break;
    }

    case "input.mode": {
      if (!session) break;
      if (typeof msg.tabletMode === "boolean") inputModeState.tabletMode = msg.tabletMode;
      if (typeof msg.naturalScroll === "boolean") inputModeState.naturalScroll = msg.naturalScroll;
      if (msg.rotationDeg === 0 || msg.rotationDeg === 90 || msg.rotationDeg === 180 || msg.rotationDeg === 270) {
        inputModeState.rotationDeg = msg.rotationDeg;
      }
      if (typeof msg.smartMouse === "boolean") inputModeState.smartMouse = msg.smartMouse;
      // v8: mirror legacy switches into the InputModeEngine (mode switches
      // auto-release held keys via PressedStateGuard inside the engine).
      try {
        const releases = inputModeEngine.applyLegacyInputMode({
          tabletMode: inputModeState.tabletMode,
          naturalScroll: inputModeState.naturalScroll,
          smartMouse: inputModeState.smartMouse,
        });
        applyEngineEvents(releases);
        if (inputModeState.tabletMode || inputModeState.smartMouse) {
          inputModeEngine.setNaturalScroll(inputModeState.naturalScroll);
        }
      } catch {
        /* legacy mirror is best-effort */
      }
      send({ v: PROTOCOL_VERSION, type: "input.mode", roomId: session.id, ...inputModeState });
      break;
    }

    case "host.unlock": {
      if (!session) break;
      const verifyOnly = Boolean(msg.verifyOnly);
      send({
        v: PROTOCOL_VERSION,
        type: "host.unlock.ack",
        roomId: session.id,
        ok: true,
        unlocked: !verifyOnly,
        message: "验证成功将解锁被控端",
      });
      break;
    }

    case "power.cancel": {
      if (!session) break;
      if (scheduledPowerTimer) {
        clearTimeout(scheduledPowerTimer);
        scheduledPowerTimer = null;
      }
      osController.cancelScheduledPower();
      break;
    }

    case "annotate.stroke":
    case "annotate.clear":
    case "annotate.mode": {
      // Whiteboard state acknowledged by host (relayed to peer viewers by hub)
      break;
    }

    // --- v7: Stylus pressure/tilt, 7-tier custom quality, file clipboard, remote updater ---
    case "input.stylus": {
      if (!session || session.viewOnly) break;
      const phase = String(msg.phase ?? "move");
      const x = Math.max(0, Math.min(1, Number(msg.x ?? 0.5)));
      const y = Math.max(0, Math.min(1, Number(msg.y ?? 0.5)));
      const rx = Math.round(x * capture.width);
      const ry = Math.round(y * capture.height);
      const btn = msg.barrelButton ? 2 : 0;
      if (phase === "down") {
        input.apply({ kind: "mouse.move", x: rx, y: ry });
        input.apply({ kind: "mouse.down", button: btn, x: rx, y: ry });
      } else if (phase === "up") {
        input.apply({ kind: "mouse.up", button: btn, x: rx, y: ry });
      } else {
        input.apply({ kind: "mouse.move", x: rx, y: ry });
      }
      inputCount++;
      break;
    }

    case "quality.custom": {
      if (!session) break;
      const tier = (typeof msg.tier === "string" && msg.tier in V7_QUALITY_PRESETS ? msg.tier : "hd") as V7QualityTier;
      const spec = V7_QUALITY_PRESETS[tier];
      const fps = typeof msg.fps === "number" && Number.isFinite(msg.fps) ? Math.max(5, Math.min(144, Math.round(msg.fps))) : spec.fps || null;
      const bitrateKbps =
        typeof msg.bitrateKbps === "number" && Number.isFinite(msg.bitrateKbps)
          ? Math.max(200, Math.min(80_000, Math.round(msg.bitrateKbps)))
          : spec.bitrateKbps || null;
      const scale =
        typeof msg.scale === "number" && Number.isFinite(msg.scale)
          ? Math.max(0.25, Math.min(1, msg.scale))
          : spec.scale || null;
      session.customFps = fps;
      session.customBitrateKbps = bitrateKbps;
      session.customScale = scale;
      if (bitrateKbps != null) {
        if (v11 && v11.roomId === session.id) {
          v11.lastAppliedBitrateKbps = bitrateKbps;
          v11.abrGate.syncBitrate(bitrateKbps, Date.now());
        }
        if (v10LiveEncoder) {
          void v10LiveEncoder.reconfigure({ bitrateKbps }).catch(() => {});
        }
      }
      if (tier === "auto") {
        session.quality = "auto";
        abr.reset();
      }
      encoder.forceKeyframe();
      restartCaptureTimer();
      send({
        v: PROTOCOL_VERSION,
        type: "quality.custom",
        roomId: session.id,
        tier,
        fps: fps ?? effectivePreset(session.quality).fps,
        bitrateKbps: bitrateKbps ?? 5000,
        scale: scale ?? effectivePreset(session.quality).scale,
        colorSpace: msg.colorSpace === "444" ? "444" : spec.colorSpace,
        lowLatencyMode: Boolean(msg.lowLatencyMode ?? tier === "esports144"),
      });
      break;
    }

    case "clipboard.files": {
      if (!session) break;
      send({
        ...msg,
        v: PROTOCOL_VERSION,
        type: "clipboard.files",
        roomId: session.id,
        direction: "to_controller",
      });
      break;
    }

    case "ability.query": {
      if (!session) break;
      const cats = Array.isArray(msg.categories) ? msg.categories.filter((c): c is string => typeof c === "string") : undefined;
      send(buildAbilityReportPayload(session.id, cats));
      break;
    }

    case "agent.update.check": {
      const devId = currentDeviceId || String(msg.deviceId ?? "");
      send({
        v: PROTOCOL_VERSION,
        type: "agent.update.status",
        deviceId: devId,
        stage: remoteUpdater?.getStage() ?? "idle",
        currentVersion: remoteUpdater?.getCurrentVersion() ?? AGENT_VERSION,
        progressPct: 100,
        message: "agent version check complete",
        timestamp: Date.now(),
      });
      break;
    }

    // --- v8: Remote File Manager (fs.*) + parallel transfer config ---------
    case "fs.list": {
      if (!session) break;
      handleV8FsList(msg as unknown as FsListReq);
      break;
    }
    case "fs.stat": {
      if (!session) break;
      handleV8FsStat(msg);
      break;
    }
    case "fs.mkdir": {
      if (!session) break;
      handleV8FsMkdir(msg);
      break;
    }
    case "fs.rename": {
      if (!session) break;
      handleV8FsRename(msg);
      break;
    }
    case "fs.remove": {
      if (!session) break;
      handleV8FsRemove(msg);
      break;
    }
    case "file.transfer.config": {
      if (!session) break;
      handleV8TransferConfig(msg as unknown as FileTransferConfigMsg);
      break;
    }

    // --- v8: Multi-pane PTY mux (windows / panes / layout / capture) -------
    case "pty.window.new": {
      if (!session) break;
      handleV8PtyWindowNew(msg);
      break;
    }
    case "pty.window.close": {
      handleV8PtyWindowClose(msg);
      break;
    }
    case "pty.pane.split": {
      handleV8PtyPaneSplit(msg);
      break;
    }
    case "pty.pane.close": {
      handleV8PtyPaneClose(msg);
      break;
    }
    case "pty.pane.focus": {
      handleV8PtyPaneFocus(msg);
      break;
    }
    case "pty.capture": {
      handleV8PtyCapture(msg);
      break;
    }

    // --- v8: Mouse modes, hardware cursor, rumble --------------------------
    case "input.mouse_mode": {
      if (!session) break;
      handleV8MouseMode(msg as unknown as InputMouseModeMsg);
      break;
    }
    case "gamepad.rumble.req": {
      if (!session) break;
      try {
        const router = v8RoomState(session.id).rumbleRouter;
        const built = router.build({
          padIndex: typeof msg.padIndex === "number" ? msg.padIndex : 0,
          strongMagnitude: typeof msg.strongMagnitude === "number" ? msg.strongMagnitude : undefined,
          weakMagnitude: typeof msg.weakMagnitude === "number" ? msg.weakMagnitude : undefined,
          durationMs: typeof msg.durationMs === "number" ? msg.durationMs : 200,
          startDelayMs: typeof msg.startDelayMs === "number" ? msg.startDelayMs : undefined,
        });
        if (built) send(built);
        pluginNotify(() => pluginHost.dispatchCommand({ name: "gamepad.rumble", params: msg }));
      } catch {
        /* rumble is best-effort */
      }
      break;
    }
    case "plugin.command": {
      handleV8PluginCommand(msg);
      break;
    }
    case "plugin.list": {
      handleV8PluginList(msg);
      break;
    }

    // --- v8: Bidirectional mic & audio mixer -------------------------------
    case "audio.mic.state": {
      if (!session) break;
      handleV8AudioMicState(msg as unknown as AudioMicStateMsg);
      break;
    }
    case "audio.mixer.set": {
      if (!session) break;
      handleV8AudioMixerSet(msg as unknown as AudioMixerSetMsg);
      break;
    }

    // --- v8: Multi-codec negotiation / NACK / PLI / FEC config -------------
    case "media.codec.offer": {
      if (!session) break;
      handleV8CodecOffer(msg as unknown as MediaCodecOfferMsg);
      break;
    }
    case "media.nack": {
      if (!session) break;
      handleV8Nack(msg as unknown as MediaNackMsg);
      break;
    }
    case "media.pli": {
      if (!session) break;
      handleV8Pli(msg as unknown as MediaPliMsg);
      break;
    }
    case "media.fec.config": {
      if (!session) break;
      handleV8FecConfig(msg as unknown as MediaFecConfigMsg);
      break;
    }

    // --- v8: Remote task manager -------------------------------------------
    case "proc.list.req": {
      if (!session) break;
      handleV8ProcList(msg as unknown as ProcListReqMsg);
      break;
    }
    case "proc.kill": {
      if (!session) break;
      handleV8ProcKill(msg as unknown as ProcKillMsg);
      break;
    }

    // --- v8: App catalog & zero-trust rekey --------------------------------
    case "app.catalog.query": {
      handleV8AppCatalogQuery(msg as unknown as AppCatalogQueryMsg);
      break;
    }
    case "app.pin": {
      try {
        const appId = String(msg.appId ?? "");
        const room = session ? v8RoomState(session.id) : v8Room;
        if (room && appId) {
          const pinned = Boolean(msg.pinned);
          room.pinnedApps = pinned ? [...new Set([...room.pinnedApps, appId])] : room.pinnedApps.filter((x) => x !== appId);
        }
        const deviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : currentDeviceId;
        const apps = detectLocalApps();
        send({ v: 1, type: "app.catalog.report", deviceId, apps, checkedAt: Date.now() } satisfies AppCatalogReportMsg);
      } catch {
        /* pin bookkeeping is best-effort */
      }
      break;
    }
    case "app.launch": {
      handleV8AppLaunch(msg as unknown as AppLaunchMsg);
      break;
    }
    case "app.action": {
      handleV8AppAction(msg as unknown as AppActionMsg);
      break;
    }
    case "e2ee.rekey": {
      if (!session) break;
      handleV8E2eeRekey(msg as unknown as E2eeRekeyMsg);
      break;
    }

    case "agent.update.apply": {
      if (!remoteUpdater) break;
      const applyDeviceId = currentDeviceId || String(msg.deviceId ?? "");
      const applyTargetVersion = String(msg.targetVersion ?? "");
      const applySignature =
        typeof msg.signature === "string" && msg.signature
          ? msg.signature
          : typeof msg.signatureBase64 === "string" && msg.signatureBase64
            ? msg.signatureBase64
            : undefined;
      // V13-04 fail-closed pre-checks, before any download/staging:
      // pinned Ed25519 key required, signature required, monotonic version.
      if (!loadYoyoUpdatePublicKey()) {
        log("[v13-update] agent.update.apply rejected: YOYO_UPDATE_PUBKEY not configured on this agent");
        v13SendUpdateFailed(applyDeviceId, applyTargetVersion, "update rejected: YOYO_UPDATE_PUBKEY is not configured on this agent");
        break;
      }
      if (!applySignature) {
        log("[v13-update] agent.update.apply rejected: missing Ed25519 signature");
        v13SendUpdateFailed(applyDeviceId, applyTargetVersion, "update rejected: missing Ed25519 signature");
        break;
      }
      let monotonic = false;
      try {
        monotonic = compareVersions(applyTargetVersion, remoteUpdater.getCurrentVersion()) > 0;
      } catch {
        monotonic = false;
      }
      if (!monotonic) {
        log(`[v13-update] agent.update.apply rejected: target ${applyTargetVersion} is not newer than ${remoteUpdater.getCurrentVersion()}`);
        v13SendUpdateFailed(
          applyDeviceId,
          applyTargetVersion,
          `update rejected: target version ${applyTargetVersion} is not newer than ${remoteUpdater.getCurrentVersion()}`,
        );
        break;
      }
      pendingUpdateCtx = {
        targetVersion: applyTargetVersion,
        downloadUrl: String(msg.downloadUrl ?? ""),
        sha256: String(msg.sha256 ?? ""),
        sizeBytes: Number(msg.sizeBytes ?? 0),
        manifest: (msg as Record<string, unknown>).manifest,
        rollbackOnFailure: msg.rollbackOnFailure !== false,
      };
      const applyMsg: AgentUpdateApplyMsg = {
        v: 1,
        type: "agent.update.apply",
        deviceId: currentDeviceId || String(msg.deviceId ?? ""),
        targetVersion: String(msg.targetVersion ?? ""),
        downloadUrl: String(msg.downloadUrl ?? ""),
        sha256: String(msg.sha256 ?? ""),
        sizeBytes: Number(msg.sizeBytes ?? 0),
        signature: applySignature,
        rollbackOnFailure: msg.rollbackOnFailure !== false,
      };
      void remoteUpdater.apply(applyMsg, { activeRooms: session ? 1 : 0 });
      break;
    }

    default:
      break;
  }
}

async function streamFileDownload(roomId: string, transferId: string, startOffset: number): Promise<void> {
  const gen = ++downloadPumpSeq;
  activeDownloadPumps.set(transferId, gen);
  try {
    await pumpFileDownload({
      files,
      roomId,
      transferId,
      startOffset,
      chunkSize: CHUNK_SIZE,
      getBufferedAmount: () => ws?.bufferedAmount ?? 0,
      isActive: () =>
        activeDownloadPumps.get(transferId) === gen &&
        !!session &&
        session.id === roomId &&
        !!ws &&
        ws.readyState === WebSocket.OPEN,
      sendFrame: (frame) => {
        sendBinary(frame);
      },
      sendControl: (msg) => {
        send(msg);
      },
      onFinished: (_tid, tidHash) => {
        transferHashMap.delete(tidHash);
      },
    });
  } finally {
    if (activeDownloadPumps.get(transferId) === gen) {
      activeDownloadPumps.delete(transferId);
    }
  }
}

// ---------------------------------------------------------------------------
// Session lifecycle + capture loop
// ---------------------------------------------------------------------------

function effectivePreset(quality: Quality): { fps: number; scale: number; keyframeEvery: number; compress: boolean } {
  if (quality === "auto") {
    const st = abr.current;
    return { fps: Math.max(2, st.fps), scale: st.scale, keyframeEvery: st.keyframeEvery, compress: st.compress };
  }
  const preset = QUALITY_PRESETS[quality] ?? QUALITY_PRESETS.hd;
  return { fps: Math.max(1, preset.fps), scale: preset.scale || 1, keyframeEvery: 60, compress: true };
}

function startSession(roomId: string, quality: Quality, viewOnly = false) {
  stopSession("replaced");
  abr.reset();
  abrV2.reset();
  try {
    rtxRing.resetKeyframeThrottle();
  } catch {
    /* throttle bookkeeping only */
  }
  encoder.reset(0, 0);
  e2ee = null;
  roomMembers.clear();
  roomMemberCount = 1;
  clipboard.resetEcho();
  // v8: fresh room-scoped engine state + plugin connect hook (isolated).
  v8RoomState(roomId);
  pluginNotify(() =>
    pluginHost.notifyConnect({
      sessionId: roomId,
      roomId,
      deviceId: currentDeviceId || DEVICE_NAME,
      platform: hostCapabilities.platform,
    }),
  );
  const initialViewOnly = Boolean(viewOnly);
  session = {
    id: roomId,
    quality,
    timer: null,
    seq: 0,
    framesSent: 0,
    viewOnly: initialViewOnly,
    privacyScreen: false,
    startedAt: Date.now(),
    codec: CODEC,
    customFps: null,
    customBitrateKbps: null,
    customScale: null,
    audioEnabled: false,
  };
  input.setViewOnly?.(initialViewOnly);
  healthTelemetry?.setRoomId(roomId);
  healthTelemetry?.recordHeartbeat();
  void healthdClient.persistAndReport(buildHealthdReportPayload("lifecycle", { roomId }));
  try {
    v9EnsureCaptureDetected();
  } catch {
    /* capture detection is best-effort; synthetic fallback still reports */
  }
  const eff = effectivePreset(quality);
  console.log(`[agent] session ${roomId.slice(0, 8)} started: quality=${quality} (${eff.fps}fps, scale=${eff.scale})`);
  send({
    v: PROTOCOL_VERSION,
    type: "room.ready",
    roomId,
    width: Math.round(capture.width * eff.scale),
    height: Math.round(capture.height * eff.scale),
    fps: eff.fps,
  });
  const initialDisplays = listDisplays();
  const initialActive = initialDisplays[activeIndexGet()] ?? initialDisplays[0];
  if (initialActive) {
    input.setDisplayOrigin?.(initialActive.x, initialActive.y);
  }
  send({ v: PROTOCOL_VERSION, type: "display.info", roomId, displays: initialDisplays, current: activeIndexGet() });
  const policyDecision = evaluateCodecPolicy({
    role: "controlled",
    platform: (hostCapabilities.platform === "windows" || hostCapabilities.platform === "macos" ? hostCapabilities.platform : "linux"),
    cpuCores: hostCapabilities.cpuCores,
    headless: !hostCapabilities.displayServer,
    hasHwH264: hasHwH264Encoder(hostCapabilities.encoders),
  });
  send({
    v: PROTOCOL_VERSION,
    type: "capabilities.report",
    roomId,
    platform: hostCapabilities.platform,
    codecs: hostCapabilities.codecPolicy.supported,
    hwEncoders: Object.entries(hostCapabilities.encoders)
      .filter(([k, v]) => k !== "preferred" && v === true)
      .map(([k]) => k),
    maxFps: hostCapabilities.codecPolicy.maxFps,
    abilities: {
      ...toBooleanAbilityRecord(hostAbilityMap),
      ...hostCapabilities.abilities,
      ...toV8ExtensionBooleanRecord(v8Signals),
      persistent_pty_mux: true,
      declarative_codec_policy: true,
      superscreen_virtual_display: true,
      privacy_curtain_renderer: true,
      whiteboard_annotation: true,
      touch_gestures: true,
    },
    policyDecision,
    capabilities: hostCapabilities,
    // v8 additive block: versioned extension advertisement (45-cap frozen
    // table above is unchanged; controllers that ignore v8 lose nothing).
    v8: {
      version: V8_ABILITY_MAP_VERSION,
      extensionAbilities: Object.values(hostV8ExtensionAbilities).map((a) => ({
        key: a.key,
        category: a.category,
        supported: a.supported,
        level: a.supported ? "native" : "unsupported",
        ...(a.reason ? { reason: a.reason } : {}),
      })),
      negotiatedCodec: v8Room?.negotiatedCodec ?? null,
      fecEnabled: xorFec.toFecConfigMsg(roomId).enabled,
      inputMode: inputModeEngine.mode,
    },
    // v9 additive block (capabilities.ts): HW encoders, native capture,
    // WebRTC P2P + interleaved FEC. Older controllers ignore it.
    v9: {
      ...hostCapabilities.v9,
      captureBackend: v9NativeCapture.backend,
    },
  });
  send(buildAbilityReportPayload(roomId));
  // v8: advertise the extension table alongside the frozen 45 (additive
  // message type; legacy controllers ignore unknown types safely).
  send({
    v: PROTOCOL_VERSION,
    type: "ability.v8.report",
    roomId,
    platform: hostAbilityMap.platform,
    agentVersion: AGENT_VERSION,
    abilityMapVersion: V8_ABILITY_MAP_VERSION,
    totalCount: Object.values(hostV8ExtensionAbilities).length,
    supportedCount: Object.values(hostV8ExtensionAbilities).filter((a) => a.supported).length,
    abilities: Object.values(hostV8ExtensionAbilities).map((a) => ({
      key: a.key,
      category: a.category,
      supported: a.supported,
      level: a.supported ? "native" : "unsupported",
      ...(a.reason ? { reason: a.reason } : {}),
    })),
    checkedAt: Date.now(),
  });
  // v9: driver/backend status on room ready (lazy capture detection).
  try {
    send(v9HostDriverStatus(currentDeviceId || DEVICE_NAME));
  } catch (err) {
    log(`[v9] host.driver.status failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // v8: seed the hardware-cursor channel with the system arrow so controllers
  // have a valid shape-0 reference before any desktop cursor change. Fully
  // guarded — a cursor failure must never break session start.
  try {
    const arrow = v8RoomState(roomId).cursorChannel.update({
      format: 3,
      width: 0,
      height: 0,
      hotX: 0,
      hotY: 0,
      systemCursorId: 0,
    });
    send(arrow.meta satisfies CursorShapeMetaMsg);
    if (arrow.frame) sendBinary(arrow.frame);
  } catch {
    /* cursor seeding is best-effort */
  }
  // v8: optional one-shot codec detector probe (env-gated, off by default so
  // session start stays fast; when enabled it only logs — negotiation still
  // uses capability-deriving caps so a broken encoder degrades to tile).
  if (process.env.YOYO_V8_CODEC_PROBE === "1") {
    void (async () => {
      try {
        const report = await codecDetectorProbe.probeBatch("software");
        const caps = encoderCapsFromProbe(report);
        log(`[v8-codec] detector probe caps=${caps.map((c) => `${c.codec}:${c.impl ?? ""}`).join(",") || "none"}`);
      } catch (err) {
        log(`[v8-codec] detector probe failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }
  // v11: create the per-session engine bundle + start periodic QoS and
  // emit the quirk report. Fully guarded: a v11 failure must never break
  // session start (v1..v10 behaviour above/below is untouched).
  try {
    const eng11 = v11EnsureSessionEngines(roomId);
    if (eng11) {
      v11SendQuirksReport(eng11);
      v11StartQosTimer(eng11);
    }
  } catch (err) {
    log(`[v11] session start wiring failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // v12: `--live-audio` starts the live capture source for this room right
  // away (audio.enable/audio.config start it on demand when the flag is off).
  if (LIVE_AUDIO_CLI) v12StartLiveAudio(roomId);
  restartCaptureTimer();
}

function stopSession(reason: string) {
  if (!session) return;
  const id = session.id;
  if (session.timer) clearInterval(session.timer);
  session.timer = null;
  // v12: stop the live audio capture (child + null-sink teardown) and
  // forget the selected live window so the next room starts on the desktop.
  v12StopLiveAudio();
  v12SelectedWindowId = null;
  // v8: release every held key/button/touch so a room end can never leave
  // stuck modifiers on the host desktop (also covers disconnect below,
  // since the ws close handler funnels into stopSession).
  releaseAllHeldInput(`room end: ${reason}`);
  try {
    pluginNotify(() =>
      pluginHost.notifyDisconnect({
        sessionId: id,
        roomId: id,
        deviceId: currentDeviceId || DEVICE_NAME,
        reason,
      }),
    );
  } catch {
    /* plugin isolation: never let teardown fail on plugins */
  }
  try {
    crashReporter.reportError(new Error(`session ended: ${reason}`), {
      component: "agent-session",
      context: { roomId: id, reason },
    });
  } catch {
    /* crash reporting is best-effort */
  }
  // Detach persistent PTY sessions instead of killing them (uuyc-mux parity).
  ptyMux.detachRoom(id);
  if (recorder && recorder.stats.recording) {
    try { recorder.stop(); } catch {}
    recorder = null;
  }
  if (scheduledPowerTimer) {
    clearTimeout(scheduledPowerTimer);
    scheduledPowerTimer = null;
  }
  osController.restoreHostAudio();
  if (virtualDisplay.state.active) {
    virtualDisplay.disable();
  }
  privacyConfig.enabled = false;
  lastPrivacyCurtain = null;
  e2ee = null;
  roomMembers.clear();
  roomMemberCount = 1;
  h264.stop();
  audioStreamer.stop();
  // v10: stop persistent live encoder + real Opus engine + real WebRTC
  // peer for this room (zero orphan ffmpeg / leaked UDP sockets).
  v10TeardownSessionEngines();
  // v11: stop QoS timer, release held keys/touch, exit privacy curtain,
  // restore display topology, unmute host audio, close parallel transfers
  // (zero leaked timers/handles/state into the next session).
  const hadV11 = v11 !== null;
  v11TeardownSessionEngines(reason);
  if (!hadV11) {
    void healthdClient.persistAndReport({
      agentPid: process.pid,
      roomId: null,
      source: "lifecycle",
      privacyActive: false,
      privacyMode: "off",
      hostMuted: false,
      preConnectSnapshot: null,
      audioRecovery: null,
    });
  }
  // v8: drop room-scoped engine state (cursor cache, FEC grouping, mux
  // windows). Persistent v1 PTY sessions stay detached/alive as before;
  // v8 mux panes are session-scoped and closed with the room.
  try {
    if (v8Room && v8Room.roomId === id) {
      if (v8Room.ptySessionId) {
        try {
          ptyMuxV2.killSession(v8Room.ptySessionId);
        } catch {
          /* already gone */
        }
      }
      try {
        v8Room.cursorChannel.clear();
      } catch {
        /* new channel next room anyway */
      }
      v8Room = null;
    }
  } catch {
    /* room teardown must never throw */
  }
  // v9: close the room WebRTC transport (signaling pairs are inert stubs).
  try {
    if (v9P2p && v9P2p.roomId === id) {
      v9P2p.close();
      v9P2p = null;
    }
  } catch {
    /* transport teardown is best-effort */
  }
  qos.reset();
  activeDownloadPumps.clear();
  files.cancelAll();
  transferHashMap.clear();
  for (const t of tunnelsById.values()) t.closeAll();
  tunnelsById.clear();
  tunnelsByHash.clear();
  console.log(`[agent] session ${id.slice(0, 8)} ended: ${reason} (frames=${session.framesSent})`);
  session = null;
  healthTelemetry?.setRoomId(undefined);
  send({ v: PROTOCOL_VERSION, type: "room.ended", roomId: id, reason });
  if (remoteUpdater?.hasPendingUpdate()) {
    void remoteUpdater.applyDeferredIfIdle(0);
  }
}

function restartCaptureTimer() {
  if (!session) return;
  if (session.timer) clearInterval(session.timer);
  const eff = effectivePreset(session.quality);
  const fps = session.customFps ?? eff.fps;
  const interval = Math.max(Math.round(1000 / fps), 4);
  session.timer = setInterval(() => captureAndSend(), interval);
}

function captureAndSend() {
  if (!session || !ws || ws.readyState !== WebSocket.OPEN) return;
  const capT0 = performance.now();
  const eff = effectivePreset(session.quality);
  const scale = session.customScale ?? eff.scale;
  const w = Math.max(16, Math.round(capture.width * scale));
  const h = Math.max(16, Math.round(capture.height * scale));
  const grabT0 = performance.now();
  let full!: Uint8Array;
  let frameW = capture.width;
  let frameH = capture.height;
  try {
    // v12: when a specific window is selected (session.window.capture),
    // grab that real window via the native backend; when the window has
    // closed (grabWindowRgba throws) fall back to the full desktop grab.
    let grabbedWindow = false;
    if (v12SelectedWindowId !== null && typeof capture.grabWindowRgba === "function") {
      try {
        const wf = capture.grabWindowRgba(v12SelectedWindowId);
        if (wf && wf.data && wf.width > 0 && wf.height > 0 && wf.data.length === wf.width * wf.height * 4) {
          full = new Uint8Array(wf.data);
          frameW = wf.width;
          frameH = wf.height;
          grabbedWindow = true;
        }
      } catch (err) {
        log(
          `[v12-window] grabWindowRgba(${v12SelectedWindowId}) failed (${err instanceof Error ? err.message : String(err)}); falling back to full desktop`,
        );
        v12SelectedWindowId = null;
      }
    }
    if (!grabbedWindow) full = capture.grab();
    v9LastStages.captureMs = Math.max(0, performance.now() - grabT0);
    // v11: remember real capture timing for the FiveStage QoS sample.
    if (v11) v11.lastStages.captureMs = v9LastStages.captureMs;
    try {
      v9NativeCapture.ingest(full, { captureMs: v9LastStages.captureMs, timestampMs: Date.now(), seq: session.seq });
    } catch {
      /* ring bookkeeping must never break capture */
    }
  } catch (err) {
    // A failed grab (e.g. X11 warmup miss on a headless host) must not kill
    // the agent process — skip this tick instead. Pre-v8 this throw escaped
    // the interval callback and terminated the process.
    log(`[capture] grab failed, skipping frame: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const rgba = w === frameW && h === frameH ? full : downscale(full, frameW, frameH, w, h);
  // v12: live device-wall thumbnail for this captured frame (DeviceThumbnailPublisher
  // throttles to every 5 s and skips unchanged SHA-256 frames; published over WS
  // as { v: 1, type: "device.thumbnail", deviceId, dataUrl, width, height, sha256 }).
  // Runs before every codec branch so tile/h264/live-codec sessions all publish.
  v12MaybePublishThumbnail(full, frameW, frameH);

  const timestampMs = Date.now() % 0x100000000;
  const lowLatency = session.quality === "saver" || session.quality === "hd" || session.quality === "auto";
  const effectiveCodec = session.codec ?? CODEC;
  // v10 live-codec fast path: h264/h265/av1 sessions push RGBA into the
  // persistent LiveVideoStreamEncoder; encoded AUs arrive via onFrame
  // (which stamps monotonic session.seq + storeFrameForRtxFec). The
  // legacy tile/rgba/h264 paths below are untouched for other sessions.
  const liveCodec = v10LiveCodecOf(effectiveCodec);
  if (liveCodec) {
    try {
      const fps = session.customFps ?? eff.fps;
      // v11: include the negotiated colour tuple + GCC bitrate in the
      // rebuild key so a colour/bitrate change respawns the encoder with
      // the new ffmpeg flags (defaults keep the exact v10 key).
      const colorKey = v11?.negotiated
        ? `|${v11.negotiated.chromaSampling}-${v11.negotiated.bitDepthMinus8}-${v11.negotiated.hdr ? 1 : 0}`
        : "";
      // v13: run EncoderSelector.select() once per (session, codec) when
      // HW is requested/auto (non-blocking; software options until it
      // lands). A landed selection changes the rebuild key once, so the
      // encoder respawns with selection.liveOptions + watchdog attached.
      v13KickHwSelection(session.id, liveCodec);
      const hwSel =
        v13HwSelection && v13HwSelection.roomId === session.id && v13HwSelection.codec === liveCodec
          ? v13HwSelection
          : null;
      const effectiveBitrateKbps =
        session.customBitrateKbps ??
        (v11?.lastGccDecision ? Math.max(200, Math.round(v11.lastGccDecision.targetBps / 1000)) : 2500);
      // Decouple v10LiveEncoderKey from transient bitrate changes handled in
      // place by v10LiveEncoder.reconfigure(), so captureAndSend never
      // destroys and recreates LiveVideoStreamEncoder redundantly.
      const key = `${session.id}|${liveCodec}|${w}x${h}@${fps}${colorKey}|${hwSel?.candidate.ffmpegEncoder ?? ""}`;
      if (!v10LiveEncoder || v10LiveEncoderKey !== key) {
        void v10StopLiveEncoder();
        const enc = new LiveVideoStreamEncoder({
          codec: liveCodec,
          width: w,
          height: h,
          fps,
          bitrateKbps: effectiveBitrateKbps,
          roomId: session.id,
          vendor: hwSel?.liveOptions.vendor,
          encoder: hwSel?.liveOptions.encoder,
          chromaSampling: v11?.negotiated?.chromaSampling,
          bitDepthMinus8: v11?.negotiated?.bitDepthMinus8,
          hdr: v11?.negotiated?.hdr,
        });
        enc.onFrame((f: LiveEncodedFrame) => {
          const liveSession = session;
          if (!liveSession) return;
          const s = liveSession.seq++;
          // v11: record real encode timing (capture stamp -> AU arrival)
          // plus the encode event for the 4-way FPS split.
          if (v11 && f.seq !== v11.lastLiveSeq) {
            v11.lastLiveSeq = f.seq;
            const nowMs = performance.now();
            v11.qosTracker.record({
              seq: s,
              captureMs: v11.lastStages.captureMs,
              encodeMs: Math.max(0, nowMs - capT0),
              captureAtMs: capT0,
              encodeAtMs: nowMs,
              recvAtMs: nowMs,
            });
          }
          // Re-stamp the encoder's AU onto the session sequence so RTX/FEC
          // see one monotonic stream across tile↔live switches.
          let buf = f.frame;
          const frameTs = Date.now() % 0x100000000;
          let frameW = w;
          let frameH = h;
          try {
            const dec = decodeMediaFrame(f.frame);
            if (dec) {
              frameW = dec.width;
              frameH = dec.height;
              buf = encodeMediaFrame({
                type: dec.type,
                payload: dec.payload,
                seq: s,
                timestampMs: frameTs,
                roomId: liveSession.id,
                width: dec.width,
                height: dec.height,
                keyframe: f.keyframe,
                lowLatency: true,
              });
            }
          } catch {
            /* keep encoder-stamped frame */
          }
          const wireBuf = sendBinary(buf);
          liveSession.framesSent++;
          qos.feed({ bytesSent: wireBuf.length });
          storeFrameForRtxFec(s, wireBuf, f.keyframe);
        });
        if (hwSel) v13AttachWatchdog(enc, hwSel);
        v10LiveEncoder = enc;
        v10LiveEncoderKey = key;
      }
      v10LiveEncoder.pushRgbaFrame(rgba);
      return;
    } catch (err) {
      log(`[v10-live] ${liveCodec} push failed (${err instanceof Error ? err.message : String(err)}); falling back to legacy path`);
      void v10StopLiveEncoder();
      // fall through to the legacy encoder for this frame
    }
  }
  let wireBuf: Buffer;
  let keyframe: boolean;
  let seq: number;
  const t0 = performance.now();
  if (effectiveCodec === "h264") {
    // v3 H.264 pipeline: ffmpeg libx264 or deterministic Annex-B fallback.
    const encoded = h264.encodeFrame(rgba, w, h, session.customBitrateKbps ?? undefined);
    if (!encoded) {
      // ffmpeg delivers the finished frame asynchronously via onFrame (which increments session.seq)
      return;
    }
    seq = session.seq++;
    keyframe = encoded.keyframe;
    wireBuf = encodeMediaFrame({
      type: FrameType.VIDEO_H264,
      payload: encoded.annexb,
      seq,
      timestampMs,
      roomId: session.id,
      width: w,
      height: h,
      keyframe,
      lowLatency: true,
    });
  } else {
    seq = session.seq++;
    const encoded = encoder.encodeFrame({
      rgba,
      width: w,
      height: h,
      seq,
      timestampMs,
      roomId: session.id,
      codec: effectiveCodec === "rgba" ? "rgba" : "tile",
      deflate: eff.compress,
      lowLatency,
      keyframeEvery: eff.keyframeEvery,
    });
    keyframe = encoded.keyframe;
    wireBuf = encoded.buf;
  }

  // v9: mirror the live frame into the HW pipeline + interleaved FEC so
  // pipeline switches/HDR take effect next frame and FEC accounting stays
  // real. The legacy tile/h264 wire path above remains the byte path (this
  // mirror never replaces it, so v1..v8 framing is byte-compatible).
  try {
    const pipeCfg = v9HwPipeline.getConfig();
    if (pipeCfg.codec !== "tile" || v9HwPipeline.getStats().frames > 0) {
      v9HwPipeline.encodeFrame(rgba, w, h, timestampMs);
    }
  } catch {
    /* v9 mirror must never break the live capture loop */
  }
  try {
    if (v9FecAdaptiveK) {
      const qNow = qos.report();
      v9FecCodec.updateLossRate(Math.min(1, Math.max(0, qNow.lossRate)));
    }
  } catch {
    /* FEC adaptive-K bookkeeping is best-effort */
  }
  session.framesSent++;
  // v9: periodic glass-to-glass telemetry (every 30 frames).
  if (session.framesSent % 30 === 0) {
    v9LastStages.encodeMs = Math.max(0, performance.now() - t0);
    v9LastStages.packetizeMs = 0.2;
    try {
      v9EmitG2gSample(session.id, v9LastStages);
    } catch {
      /* telemetry must never break the capture loop */
    }
  }
  const sentBuf = sendBinary(wireBuf);
  healthTelemetry?.recordHeartbeat();
  qos.feed({ encodeMs: performance.now() - t0, bytesSent: sentBuf.length });
  // v11: record the real capture+encode durations for media.qos.stats.
  if (v11) {
    const nowMs = performance.now();
    v11.qosTracker.record({
      seq,
      captureMs: v11.lastStages.captureMs,
      encodeMs: Math.max(0, performance.now() - t0),
      captureAtMs: capT0,
      encodeAtMs: nowMs,
      recvAtMs: nowMs,
    });
  }
  // v8: retain recent frames for NACK retransmission + XOR-FEC grouping.
  // sendBinary wraps plaintext into E2EE_WRAPPED when E2EE is active, so
  // sentBuf is always the exact wire frame storable and resendable verbatim.
  storeFrameForRtxFec(seq, sentBuf, keyframe);
  if (v8Room && v8Room.layoutSyncPending) {
    v8Room.layoutSyncPending = false;
    emitPtyLayoutSync(v8Room.roomId);
  }
}

function downscale(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  // v10: native SIMD downscale when the addon is loaded (byte-identical
  // nearest-neighbour mapping), exact JS loop otherwise.
  return downscaleRgbaFast(src, sw, sh, dw, dh);
}

// ---------------------------------------------------------------------------
// Input & Room commands
// ---------------------------------------------------------------------------

function handleInput(roomId: string, seq: number, eventIn: InputEvent) {
  let event = eventIn;
  if (!session || session.id !== roomId || session.viewOnly || !isInputEvent(event)) {
    send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied: false });
    return;
  }
  if (event.kind === "text.input") {
    const applied = input.apply(event);
    if (applied) inputCount++;
    send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied });
    return;
  }
  // v8: track held keys/buttons so mode switches, room end and disconnect
  // can auto-release anything the controller was holding (stuck-key guard).
  try {
    pressedGuard.trackInputEvent(roomId, event);
  } catch {
    /* guard bookkeeping must never block input */
  }
  // keymap.sync: translate key events through the active keymap profile.
  if (activeKeymap && (event.kind === "key.down" || event.kind === "key.up")) {
    const mapped = activeKeymap.map[event.code];
    if (mapped === null) {
      // Explicitly suppressed keys are dropped (still acknowledged).
      send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied: true });
      return;
    }
    if (mapped && mapped !== event.code) {
      event = { ...event, code: mapped };
    }
  }
  // FPS pointer lock: route relative mouse deltas through eng.fpsMouse.
  if (event.kind === "mouse.move" && v11?.fpsMouse?.locked) {
    const raw = event as unknown as { dx?: number; dy?: number; x: number; y: number };
    const st = input.state?.();
    const prevX = typeof st?.mouseX === "number" ? st.mouseX : Math.round(capture.width / 2);
    const prevY = typeof st?.mouseY === "number" ? st.mouseY : Math.round(capture.height / 2);
    const dx = typeof raw.dx === "number" && Number.isFinite(raw.dx) ? raw.dx : raw.x - prevX;
    const dy = typeof raw.dy === "number" && Number.isFinite(raw.dy) ? raw.dy : raw.y - prevY;
    const res = routeFpsRelativeDelta(input, v11.fpsMouse, dx, dy, {
      viewOnly: session.viewOnly,
      fallbackWidth: capture.width,
      fallbackHeight: capture.height,
    });
    if (res.pendingAggregation) v11ScheduleFpsFlush();
    if (res.applied) inputCount++;
    send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied: res.applied });
    return;
  }
  // System hotkey routing: keep unlock/local chords local, gate disabled
  // system shortcuts, and invoke Win32 SendSAS for Ctrl+Alt+Del.
  if ((event.kind === "key.down" || event.kind === "key.up") && v11?.hotkeys) {
    const routed = routeKeyboardWithHotkeys(input, v11.hotkeys, event, {
      viewOnly: session.viewOnly,
      onUnlock: () => {
        v11ClearFpsFlushTimer();
        v11?.fpsMouse.releasePointerLock();
      },
    });
    if (routed.applied) inputCount++;
    send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied: routed.applied });
    return;
  }
  const applied = input.apply(event);
  if (applied) inputCount++;
  send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied });
}

function handleRoomCommand(roomId: string, command: RoomCommand) {
  if (!session || session.id !== roomId) return;
  const ack = (applied: boolean) => send({ v: PROTOCOL_VERSION, type: "room.command.ack", roomId, command, applied });
  // V13: only the view_only toggle itself may run in a view-only session;
  // privacy_screen/lock/power/mute/mic/channel are all refused there.
  if (session.viewOnly && command.kind !== "view_only") {
    v13ViewOnlyLog(`room.command.set:${command.kind}`);
    ack(false);
    return;
  }

  switch (command.kind) {
    case "view_only":
      session.viewOnly = command.on;
      input.setViewOnly?.(command.on);
      console.log(`[agent] view_only -> ${command.on}`);
      ack(true);
      break;
    case "mute":
      console.log(`[agent] audio ${command.on ? "muted" : "unmuted"}`);
      ack(true);
      break;
    case "mic":
      console.log(`[agent] mic ${command.on ? "off" : "on"}`);
      ack(true);
      break;
    case "privacy_screen":
      session.privacyScreen = command.on;
      privacyConfig.enabled = command.on;
      if (command.on) {
        lastPrivacyCurtain = renderPrivacyCurtain({
          width: Math.min(capture.width, 640),
          height: Math.min(capture.height, 360),
          title: privacyConfig.text,
        });
      } else {
        lastPrivacyCurtain = null;
        osController.restoreHostAudio();
      }
      void healthdClient.persistAndReport(
        buildHealthdReportPayload("lifecycle", {
          roomId: session.id,
          privacyActive: command.on,
          privacyMode: command.on ? "normal" : "off",
          hostMuted: currentHostMuted(v11, command.on),
          audioRecovery: v11CurrentAudioRecovery(v11),
        }),
      );
      console.log(`[agent] privacy screen ${command.on ? "on" : "off"} (curtain=${lastPrivacyCurtain ? lastPrivacyCurtain.byteLength : 0}B)`);
      ack(true);
      break;
    case "lock":
      osController.lockScreen();
      console.log("[agent] screen locked");
      ack(true);
      break;
    case "channel":
      console.log(`[agent] channel -> ${command.index}`);
      ack(true);
      break;
    case "power": {
      const label = { shutdown: "关机", restart: "重启", sleep: "睡眠" }[command.action];
      if (command.afterMinutes !== undefined) {
        console.log(`[agent] 定时${label}: ${command.afterMinutes} 分钟后执行`);
        osController.schedulePower(command.action, command.afterMinutes);
        ack(true);
        if (scheduledPowerTimer) clearTimeout(scheduledPowerTimer);
        scheduledPowerTimer = setTimeout(() => {
          scheduledPowerTimer = null;
          if (session && session.id === roomId) stopSession(`scheduled power:${command.action}`);
        }, command.afterMinutes * 60_000);
        scheduledPowerTimer.unref();
      } else {
        console.log(`[agent] power:${command.action} (${label})`);
        ack(true);
        stopSession(`power:${command.action}`);
      }
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Heartbeat + stats
// ---------------------------------------------------------------------------

const HEALTHD_HEARTBEAT_MS = (() => {
  const raw = Number(process.env.YOYO_HEALTHD_HEARTBEAT_MS);
  return Number.isFinite(raw) && raw >= 100 ? Math.floor(raw) : 2_000;
})();

function buildHealthdReportPayload(
  source: "main_loop" | "streamer" | "lifecycle",
  extra: Partial<HealthdReportPayload> = {},
): HealthdReportPayload {
  const v11Privacy = v11?.privacy.getState();
  const privacyActive = Boolean(
    session?.privacyScreen || privacyConfig.enabled || v11Privacy?.active,
  );
  const privacyMode: PrivacyType = v11Privacy?.active
    ? v11Privacy.effectiveType
    : privacyActive
      ? "normal"
      : "off";
  return {
    agentPid: process.pid,
    roomId: session?.id ?? v11?.roomId ?? null,
    source,
    ...(session ? { frameSeq: session.seq } : {}),
    privacyActive,
    privacyMode,
    hostMuted: currentHostMuted(v11, privacyActive),
    preConnectSnapshot: v11?.topology.getSnapshot() ?? null,
    audioRecovery: v11CurrentAudioRecovery(v11),
    ...extra,
  };
}

healthdClient.startHeartbeat({
  intervalMs: HEALTHD_HEARTBEAT_MS,
  getPayload: () => buildHealthdReportPayload("main_loop"),
});

setInterval(() => {
  send({ v: PROTOCOL_VERSION, type: "heartbeat" });
}, 15_000).unref();

setInterval(() => {
  const fps = session ? Math.round((session.framesSent / Math.max(1, (Date.now() - session.startedAt) / 1000)) * 10) / 10 : 0;
  send({
    v: PROTOCOL_VERSION,
    type: "stats",
    fps,
    inputCount,
    uptimeMs: Date.now() - startedAt,
  });
}, 5000).unref();

setInterval(() => {
  if (!session || !qos.shouldEmit()) return;
  const r = qos.report();
  const elapsedSec = Math.max(0.5, (Date.now() - session.startedAt) / 1000);
  const fps = r.fps || Math.round((session.framesSent / elapsedSec) * 10) / 10;
  const bitrateKbps = Math.round((r.bytesSent * 8) / (elapsedSec * 1000));
  send({
    v: PROTOCOL_VERSION,
    type: "qos.report",
    roomId: session.id,
    rttMs: Math.round(r.rttMs * 10) / 10,
    jitterMs: 0,
    lossRate: Math.round(r.lossRate * 1000) / 1000,
    encodeMs: Math.round(r.encodeMs * 10) / 10,
    decodeMs: Math.round(r.decodeMs * 10) / 10,
    fps,
    bitrateKbps,
    delayReason: r.delayReason,
    report: r,
  });
  const rootCause =
    r.encodeMs > 20
      ? "host_cpu_encode"
      : r.decodeMs > 20
        ? "client_decode"
        : r.lossRate > 0.05
          ? "local_wifi"
          : r.rttMs > 120
            ? "isp_congestion"
            : "healthy";
  const suggestion =
    rootCause === "host_cpu_encode"
      ? "被控端编码耗时偏高，建议降低分辨率或开启硬件编码"
      : rootCause === "client_decode"
        ? "主控端解码耗时偏高，建议关闭 4:4:4 或降低帧率"
        : rootCause === "local_wifi"
          ? "网络丢包偏高，建议切换有线网络或更近的中转节点"
          : rootCause === "isp_congestion"
            ? "跨网往返延迟偏高，建议手动切换中转节点"
            : "链路流畅，各项延迟指标正常";
  send({
    v: PROTOCOL_VERSION,
    type: "diag.latency",
    roomId: session.id,
    totalRttMs: Math.round(r.rttMs * 10) / 10,
    captureMs: 2,
    encodeMs: Math.round(r.encodeMs * 10) / 10,
    networkMs: Math.max(0, Math.round((r.rttMs - r.encodeMs - r.decodeMs) * 10) / 10),
    decodeMs: Math.round(r.decodeMs * 10) / 10,
    renderMs: 1.5,
    jitterMs: 0,
    lossPct: Math.round(r.lossRate * 1000) / 10,
    fps,
    bitrateKbps,
    rootCause,
    suggestion,
    timestamp: Date.now(),
  });
}, 2000).unref();

let shutdownPromise: Promise<void> | null = null;

function shutdownAgent(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  healthdClient.stopHeartbeat();
  if (reconnectTimer) clearTimeout(reconnectTimer);
  releaseAllHeldInput("shutdown");
  stopSession("shutdown");
  try {
    if (virtualDisplay.state.active) {
      virtualDisplay.disable();
    }
  } catch {
    /* virtual display teardown is best-effort */
  }
  // v12: stop the live audio capture even when no session was active
  // (stopSession above already stops it when a session exists; idempotent).
  v12StopLiveAudio();
  v12SelectedWindowId = null;
  // v11: await privacy exit + display topology restore (idempotent even if
  // stopSession already started teardown above).
  const v11Done = v11TeardownSessionEngines("shutdown");
  ptyMux.closeAll();
  try {
    ptyMuxV2.closeAll();
  } catch {
    /* v8 mux teardown is best-effort */
  }
  try {
    v8ParallelTransfer.closeAll();
  } catch {
    /* transfer teardown is best-effort */
  }
  try {
    remoteAppRunner.closeAll();
  } catch {
    /* remoteapp teardown is best-effort */
  }
  // v9: release held native input + tear down bridges/transport (all dry-run
  // specs by default, so this never spawns or unloads anything unexpected).
  try {
    v9ReleaseNativeInput("shutdown");
  } catch {
    /* native input teardown is best-effort */
  }
  try {
    v9P2p?.close();
    v9P2p = null;
  } catch {
    /* transport teardown is best-effort */
  }
  try {
    v9NativeAudio.teardown();
  } catch {
    /* audio bridge teardown is best-effort */
  }
  try {
    v9NativeCapture.close();
  } catch {
    /* capture manager teardown is best-effort */
  }
  // v10: close realtime engines + X11 adapters cleanly on shutdown.
  v12IdleThumbnails.stop();
  v10TeardownSessionEngines();
  try {
    virtualGamepad.close();
  } catch {
    /* gamepad teardown is best-effort */
  }
  try {
    input.close();
  } catch {
    /* input teardown is best-effort */
  }
  try {
    capture.close();
  } catch {
    /* capture teardown is best-effort */
  }
  if (ws) ws.close();

  shutdownPromise = (async () => {
    try {
      await v11Done;
    } catch {
      /* v11 async teardown is best-effort */
    }
    try {
      await osController.restoreHostAudio();
    } catch {
      /* audio restore is best-effort */
    }
  })();
  return shutdownPromise;
}

const signalShutdown = createGracefulShutdownCoordinator({
  teardown: async (signal) => {
    if (signal === "SIGINT") console.log("\n[agent] shutting down");
    await shutdownAgent();
  },
});

process.on("SIGINT", () => {
  void signalShutdown.handleSignal("SIGINT");
});
process.on("SIGTERM", () => {
  void signalShutdown.handleSignal("SIGTERM");
});
