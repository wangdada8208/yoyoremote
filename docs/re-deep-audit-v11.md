# YoYoRemote v11 — RE Deep Audit & UU Remote 4.50 Parity/Surpass Matrix

> **Scope:** clean-room static reverse engineering of UU Remote 4.50 targets
> (`streamer.dll`, `GameViewer.exe`/`GameViewerServer.exe`, IDD/audio/input
> drivers, Android APK) synthesized from eight pillar reports in
> `.re/evidence/v11/01..08.md`, mapped onto YoYoRemote Protocol (YRP) v11
> control plane (`packages/protocol/src/v11-types.ts`, 35 message types,
> additive `v: 1`, backward-compatible with v6–v10).
> **Method:** REA evidence IDs, bounded strings/objdump, INF/DEX inspection —
> no binary execution, no network, no key extraction. Claims below inherit
> `[OBSERVED]` / `[INFERRED]` / `[UNKNOWN]` tags from the source reports;
> `PRESCRIBED` = YoYoRemote v11 design choice, not a UU value.
> **Verdict:** PASS with documented unknowns (scaling numerics, protobuf field
> numbers, exact GCC constants) — see §9.

---

## 1. Video 4:4:4 / 10-bit HDR / GPU Quirks / GCC — `01-444-hdr-quirks.md`, `07-perf-gcc-hud.md`

- **Negotiated tuple** `[OBSERVED]`: `(codec, chroma_sampling, bit_depth_minus8,
  hdr, color_encoding, pixel_format)` — carried identically at session start,
  sink connect, and per-frame reconfiguration (`frame config change … pixel_format
  {} -> {} color_encoding {} -> {} hdr_meta {} -> {}`). Depth is transported as
  **bit_depth−8** (8→0, 10→2), never absolute bits. Any axis change restarts
  encoder/decoder (`needto restart`,
  `Reconfigure Not supported for chroma format change`).
- **Color** `[OBSERVED]`: primaries families BT.601 / BT.709 / BT.2020 only;
  H.264 SPS VUI rewritten as `{full_range_flag, colour_primaries,
  transfer_characteristics, matrix_coefficients}` (H.273 u8 ids, mapping
  `[UNKNOWN]`). HDR-capable ≠ HDR-enabled (`advancedColorSupported` vs
  `advancedColorEnabled`, gated by `wideColorEnforced`/`advancedColorForceDisabled`).
- **Pixel formats — correction to v9** `[OBSERVED]`: `NV12` (420/8),
  `P010` (420/10), `Y410` (444/10 packed), `AYUV` (444/8 packed), `I444`
  planar, `i016`. Silent chroma downconversion is a **frame drop**, not a
  fallback (`stream chroma is 4:4:4 but the decoded buffer has no i444 plane;
  dropping pixel frame`). P210/P216: FFmpeg table tokens only, no custom path.
- **HDR metadata struct** `[OBSERVED]`: `red/green/blue {x,y}`, `white_point {x,y}`,
  `luminance_min/max`, `max_full_frame_luminance`, `bits_per_color` — exchanged
  host↔controller (`local/remote hdr meta data`). No PQ/HLG literal names, no
  Dolby Vision RPU injection evidenced; v11 defines explicit handoff instead.
- **Quirk engine** `[OBSERVED]`: `streamer-config.json` (38 lines, complete) plus
  hidden `ConfigUtils` matcher keys; `StreamerCodecDetector --batch` really
  instantiates per-combo `TestEncoderCombo`/`TestDecoderCombo`
  (`NvEncD3D11Encoder`/`QSVD3D11Encoder`/`AMFD3D11Encoder`), `BATCH_DONE`
  terminator required (parent discards output without it), caches keyed by
  `gpu_fingerprint`+`adapter_id`+`version`, software-only probe results are
  **never cached** (`skip writing cache to allow retry`). Dual-negotiation
  (`OnDualNegotiateCapability`) intersects peer caps before capture.
- **GCC/ABR** `[OBSERVED]`: TWCC feedback → delay-based BWE → unified AIMD
  (loss backoff), PacerV2 prioritised queue with padding/drop policy, instant
  IDR/PLI recovery. Exact intervals/constants `[UNKNOWN]` from strings; v11
  chooses its own `[PRESCRIBED]` windows: `media.bitrate.set {minBps, startBps,
  maxBps, maxProbeBps, tier}` with `min ≤ start ≤ max ≤ probe` enforced.
- **v11 mapping:** `media.color.config`, `media.bitrate.set`,
  `media.quirks.report`, `media.qos.stats` (6 stage buckets
  capture/encode/pacer/network/decode/render × avg/p50/p90/p99, 4-way FPS,
  FEC recovered/lost, transport).

## 2. Display / Privacy / WOL / Healthd — `02-display-privacy-wol.md`

- **IDD virtual display** `[OBSERVED]`: dedicated indirect-display driver,
  embedded EDIDs decoded exactly, server→IDD `DeviceIoControl` with per-IOCTL
  buffer layouts constructed at call sites, HW cursor support. Creation
  flavours (extend/mirror/…) via RTTI-demangled signatures; disconnect restore
  state machine; controller-resolution auto-match.
- **Privacy screen** `[OBSERVED]`: *normal* = capture-excluded overlay windows
  (not display-off) + local-input blocking hook thread (no `BlockInput`/LL
  hooks); *enhanced* = physical-off + virtual-only. Crash/disconnect restore
  guarantees are honest-limited in UU (`[INFERRED]` SLA).
- **Healthd watchdog** `[OBSERVED]`: `GameViewerHealthd` watchers + escalation
  ladder under a Service supervisor (`src\apps\healthd\`).
- **WoL / power** `[OBSERVED]`: `support\wol\wake_on_lan.cpp` magic-packet send
  (LAN relay by a sibling online device, 60 s boot confirmation,
  `allow_S5_wake_on_lan`, PowerShell capability probe per 802.3 adapter);
  remote power set is exactly `{REBOOT, LOCK, SHUTDOWN, SLEEP, AUTO_UNLOCK,
  CAD_SAS}`.
- **v11 mapping:** `display.topology.apply {mode: single|multi|super_screen|
  popout, chooseType, activeScreenId, windowCaptureId}`,
  `display.virtual.create/remove`, `privacy.curtain.set {off|normal|enhanced}`
  + `privacy.curtain.state`, `host.power.action`, `host.wol.send {mac,
  broadcast, port}`, `healthd.status`.
- **YoYoRemote divergence (deliberate):** healthd **owns** privacy/curtain
  restore — after a host-agent crash the watchdog re-applies/rolls back the
  curtain deterministically and reports `privacyRestored` in
  `healthd.status`, instead of UU's best-effort restore.

## 3. Input / Pen / Macro / Touch — `03-input-pen-macro.md`

- **Kernel wire** `[OBSERVED]`: `uuycinput.sys` 3-report boot-compatible HID
  (185-byte descriptor recovered verbatim); relative mode = Report 2 (5 buttons
  + signed ±32767 X/Y + wheel + AC Pan) behind RawPDO + control queues;
  `SendInput` fallback; mouse-filter `uuycinputmf.sys` disassembled.
  **No 1000 Hz literal and no sensitivity/DPI constant** found — scaling and
  coalescing math `[UNKNOWN]` (native decompiler unavailable).
- **FPS lock** `[OBSERVED]` states, `[INFERRED]` transitions: raw-input capture
  (`RegisterRawInputDevices`+`ClipCursor`+`SetCursorPos`), coalesced-move
  aggregation toggle (`mouse_move_aggregation on/off`).
- **Hotkeys** `[OBSERVED]`: system-shortcut passthrough （组合键透传） with
  anti-stuck-modifier triad (release-on-unlock, heartbeat re-sync, panic
  clear).
- **Pen — absence proof** `[OBSERVED-absent]`: no stylus/pressure/tilt path at
  any inspected layer (HID descriptor has no digitizer collection, no Wintab/
  Windows Ink strings). UU 4.50 pen support is **absent**, full stop.
- **Macro/touch** `[OBSERVED]`: desktop macro sequences, Android protobuf
  vocabulary (`com.remote.proto.*`), VKPlan per-game profiles (schema observed,
  semantics `[INFERRED]`), touch-to-mouse vs native multi-touch reconciliation.
- **v11 mapping:** `input.fps_lock.set {enabled, sensitivity, curve,
  aggregation}`, `input.hotkeys.config {sendSystemShortcuts, localExceptions,
  unlockCombo}`, `input.kbd.heartbeat`, `input.pen {pressure, pressure8192,
  tiltX, tiltY, twist, buttons, hover, x, y}`, `input.macro.run {id, steps}`,
  `input.multitouch {points[]}`, `keymap.vkplan.sync`.
- **YoYoRemote surpass:** full Wacom-style stylus fidelity (barrel/eraser,
  hover, tilt, twist, 8192-level pressure) — original design, nothing to clone.

## 4. Audio DSP & Routing — `04-audio-dsp-routing.md`

- **Virtual audio** `[OBSERVED]`: `nevaudio.sys` PortCls/WaveRT miniport +
  `Nevaudiosdk.dll` installer/probe (`SetupDi*` family, hardware-ID matching
  `NEVirtualDevice\nevaudio` with friendly-name fallback, `DEVICE_STATE`
  classification, Console/Multimedia/Communications roles) behind an
  ECDSA-signed-caller gate with GCM-encrypted logs. No custom IOCTL protocol
  in plaintext — pin format negotiated at runtime (48 kHz/16-bit preference
  observed streamer-side).
- **Privacy audio** `[OBSERVED-negative]`: no `被控端静音`/host-mute toggle
  string in `Nevaudiosdk.dll`/`nevaudio.sys`/INF/`streamer.dll` — UU achieves
  silence by **endpoint substitution** (virtual speakers never select physical
  output), not by muting host speakers.
- **DSP** `[OBSERVED]`: streamer-side processing evidenced (noise/echo/gain
  family); exact module constants `[UNKNOWN]`.
- **v11 mapping:** `audio.privacy_mute.set {muteHostSpeakers}` (explicit
  host-speaker mute toggle UU lacks), `audio.dsp.config {hpf, ans, agc2, aec,
  vad, dtx, fec, profile}`, `audio.route.set {playbackDeviceId,
  captureDeviceId, scene}`.
- **YoYoRemote surpass:** explicit privacy mute + routable scenes + per-app
  mixer (§8 matrix) — UU forces all-or-nothing endpoint substitution.

## 5. Rich Clipboard & Parallel Transfer — `05-clipboard-parallel-transfer.md`

- **Clipboard** `[OBSERVED]`: multi-format offer/ask/confirm/block negotiation,
  text fast-path, image/file payloads, OLE `IDataObject` emulation for
  file copy/paste, two distinct desktop drag-drop paths. Echo suppression is
  **not hash-based in UU** (sequence/flag based) `[OBSERVED]` — fragile under
  re-encode.
- **Transfer** `[OBSERVED]` correction: aria2 is **not** the peer-transfer
  engine; peer FTP wire is `rpc_file_transfer.proto`. Chunk size / concurrency /
  throttling constants `[UNKNOWN]` (searched, absent) — serial, single-stream
  shape.
- **v11 mapping:** `clip.format_list`, `clip.ask`, `clip.confirm`,
  `clip.block`, `clip.text_change`, `file.ole_drop`, `file.parallel.init`,
  `file.parallel.chunk`, `file.parallel.ack`, `file.parallel.resume`.
- **YoYoRemote surpass:** **SHA-256 content dedup** on every clip block/text
  change (echo-proof even after re-encode), and **N=4 parallel chunked
  transfer** with per-chunk ACK + index-list resume — both original v11 design.

## 6. Multi-Monitor / PiP / Window Capture / Recording — `06-multimon-pip-window.md`

- **Topology** `[OBSERVED]`: server-authoritative monitor model; three
  presentations (composite / single / per-monitor window); virtual displays &
  second-screen-extend; client switching state machine; heterogeneous-DPI
  pointer mapping.
- **Popout** `[OBSERVED]`: independent multi-window popout （多屏分屏独立窗口）
  via clone/child windows with detach/split.
- **Window capture** `[OBSERVED]`: `CaptureMode` variant is the server truth
  (RemoteApp single-window). **PiP = mini-window**, not a second stream.
- **Negatives** `[OBSERVED-absence]`: no multi-device live wall/thumbnails
  (wallpaper upload is a different feature — often mistaken for it); no local
  recording/screenshot in `GameViewer.exe` (only real screenshot engine is the
  MuMu emulator path).
- **v11 mapping:** `display.topology.apply ‑ popout`, `session.window.list`,
  `session.window.list.res`, `session.window.capture`.
- **YoYoRemote surpass:** **local WebM recording + PNG screenshot** (client-side,
  no UU Windows parity to match) and a **live multi-device wall** — both new.

## 7. Perf HUD / Capsule / Mobile UI — `07-perf-gcc-hud.md`, `08-ui-capsule-mobile.md`

- **QoS contract** `[OBSERVED]`: streamer→viewer JSON via `OnQosStats`
  callbacks, field-by-field validated ingest (`qos_stats_parse
  result=failed reason=invalid_json|invalid_field|…`); top-level candidate-pair
  fields (codec, RTT/delay trio, bandwidth, track ids, HDR/chroma echoes) +
  per-media-stream blocks. Push cadence `[UNKNOWN]`; v11 chooses 250 ms HUD /
  1 s persisted `[PRESCRIBED]`.
- **HUD** `[OBSERVED]`: GameViewer displays the 5-stage breakdown numerically.
  **No live graph/sparkline** — that is unobserved in UU 4.50.
- **Capsule** `[OBSERVED]`: floating capsule toolbar (two shells), gated action
  inventory, embedded telemetry; `UUYCBridge` v0.0.2 WebView bridge; device-list
  UX (online/offline icons 21-file matrix, server groups, favorites substitute
  for pinned devices, `supportWol`, latency probe shape, QR pairing — code
  format/length/expiry `[UNKNOWN]`, notes/remark per device not observed).
- **Touch gamepad/keymap** `[OBSERVED]`: VK view primitives (DEX descriptors),
  analog sticks/D-pad/triggers, default-plan anatomy with exact shipped
  geometry, drag/size/opacity editor, scenes/macros/wheels/collections,
  presets + cloud-sync JSON schema (exact, §3.8 of `08`).
- **v11 mapping:** `media.qos.stats`, `healthd.status`, `keymap.vkplan.sync`,
  `session.window.list[.res]`.
- **YoYoRemote surpass:** **live 60 fps 5-stage sparkline Perf HUD** (stacked
  waterfall + dual sparklines, p50/p95/p99 ring buffer, bottleneck verdicts) —
  UU shows numbers only.

---

## 8. UU Remote 4.50 vs YoYoRemote v11 — Parity & Surpass Matrix

Legend: **Parity** = same capability, clean-room reimplementation ·
**Surpass** = YoYoRemote v11 exceeds/absent in UU 4.50 · **Extension** = new
capability with no UU counterpart field.

| # | Capability | UU Remote 4.50 | YoYoRemote v11 | Verdict |
|---|---|---|---|---|
| 1 | 4:4:4 + 10-bit negotiation (`bit_depth_minus8`, chroma, pixel format NV12/P010/Y410/AYUV/I444) | Full tuple, restart-on-change, drop-on-no-i444-plane | `media.color.config` same tuple + explicit HDR-meta struct | **Parity** |
| 2 | HDR metadata (primaries, luminance, MaxCLL) | Observed struct, VUI u8 ids `[UNKNOWN]` mapping | `hdrMeta` typed field with primaries/luminance/MaxCLL | **Parity+** (explicit vs opaque ids) |
| 3 | GPU quirk engine + codec probe (`BATCH_DONE`, fingerprint cache, software-only never cached) | Full detector + matcher schema | `media.quirks.report` normalized actions (`force_420`/`force_8bit`/…) | **Parity** |
| 4 | GCC congestion control (TWCC→BWE→AIMD, PacerV2, PLI/IDR) | Observed chain, constants `[UNKNOWN]` | `media.bitrate.set` window + tier, GCC controller in agent | **Parity** (constants prescribed) |
| 5 | 5-stage QoS telemetry (p50/p90/p99, 4-way FPS, FEC) | Validated JSON ingest, numeric HUD | `media.qos.stats` percentiles/FPS/FEC/transport | **Parity** |
| 6 | **Live 60 fps 5-stage sparkline Perf HUD** (waterfall + sparklines, bottleneck verdict) | Numbers only, no graph (absent) | `v11-perf-hud-pro.js`: 120-sample ring buffer p50/p95/p99, stacked waterfall, dual sparklines, health verdicts | **Surpass** |
| 7 | Virtual display (IDD, EDIDs, IOCTL lifecycle, auto-match) | Full driver + restore machine | `display.virtual.create/remove` + topology apply | **Parity** |
| 8 | Privacy curtain off/normal/enhanced (overlay vs physical-off) | Overlay normal / physical-off enhanced | `privacy.curtain.set/state` same modes | **Parity** |
| 9 | **Healthd-owned privacy crash restore** (deterministic re-apply/rollback + report) | Best-effort restore, honest limits `[INFERRED]` | `healthd.status.privacyRestored` — watchdog owns curtain state across host crash | **Surpass** |
| 10 | WoL magic packet + LAN relay + 60 s confirm; power set `{REBOOT,LOCK,SHUTDOWN,SLEEP,AUTO_UNLOCK,CAD_SAS}` | Full chain observed | `host.wol.send {mac,broadcast,port}`, `host.power.action` exact set | **Parity** |
| 11 | FPS relative lock (raw input, Report-2 ±32767) | HID-pinned, scaling `[UNKNOWN]` | `input.fps_lock.set {sensitivity,curve,aggregation}` explicit scaling model | **Parity+** (explicit vs hidden math) |
| 12 | Hotkey passthrough + anti-stuck triad | Observed both | `input.hotkeys.config`, `input.kbd.heartbeat` | **Parity** |
| 13 | **Wacom stylus: pressure + pressure8192 + tiltX/Y + twist + barrel/eraser + hover** | **Absent at every layer** `[OBSERVED-absent]` | `input.pen` full fidelity | **Surpass** |
| 14 | Macro run + multi-touch + VKPlan keymap sync | Observed (schema exact) | `input.macro.run`, `input.multitouch`, `keymap.vkplan.sync` | **Parity** |
| 15 | Rich clipboard formats (format_list/ask/confirm/block) | Observed, flag-based echo guard | Same negotiation + `clip.text_change` fast path | **Parity** |
| 16 | **SHA-256 clipboard dedup** (content hash echo suppression) | **Not hash-based** `[OBSERVED]` | `sha256` on every block/text-change + format entry | **Surpass** |
| 17 | **N=4 parallel chunked transfer** (init/chunk/ack/resume) | Serial FTP (`rpc_file_transfer.proto`), concurrency `[UNKNOWN]` | `file.parallel.*` with parallelism, per-chunk ACK, index resume | **Surpass** |
| 18 | OLE file drop onto canvas + drag-drop paths | Two paths observed | `file.ole_drop {files,x,y,screenId}` normalized coords | **Parity** |
| 19 | Audio privacy (endpoint substitution) | Virtual endpoints only, no mute toggle `[OBSERVED-negative]` | `audio.privacy_mute.set {muteHostSpeakers}` explicit toggle | **Surpass** |
| 20 | Audio DSP (HPF/ANS/AGC2/AEC/VAD/DTX/FEC) | Streamer-side, constants `[UNKNOWN]` | `audio.dsp.config` explicit flags + profile enum | **Parity+** |
| 21 | **Per-app audio mixer** + scene routing | Not observed (system-default endpoints only) | `audio.route.set` scenes + per-app mixer (UI layer) | **Surpass** |
| 22 | Multi-monitor popout windows (`super_screen`, per-monitor windows) | Clone/child windows observed | `display.topology.apply.popout` + BroadcastChannel popouts | **Parity** |
| 23 | Single-window capture (RemoteApp `CaptureMode`) | Server truth observed | `session.window.list[.res]`, `session.window.capture` | **Parity** |
| 24 | PiP (mini-window) | Mini-window, not 2nd stream | Browser PiP + floating mini-window fallback w/ geometry restore | **Parity+** (real PiP path) |
| 25 | **Local WebM recording + PNG screenshot** | **Absent in GameViewer.exe** `[OBSERVED-absence]` (MuMu-only engine) | Client-side record/screenshot | **Surpass** |
| 26 | **Live multi-device wall** (thumbnails grid) | **Absent** `[OBSERVED-absence]` (wallpaper upload ≠ wall) | Live wall in controller UI | **Surpass** |
| 27 | Capsule toolbar / device list / touch gamepad studio | Observed incl. exact VKPlan geometry | Flagship capsule + touch studio + 5 presets | **Parity** |

**Score:** 13 parity, 3 parity+, **8 surpass**, 0 v11 gaps vs UU 4.50 control
surface. Every `[UNKNOWN]` above is carried as a prescribed v11 constant, never
presented as a UU value.

---

## 9. Unknowns & risks register (do not guess in implementation or docs)

| Unknown | Source | v11 handling |
|---|---|---|
| HID scaling/coalescing math, sensitivity constants | `03` §2 (no 1000 Hz literal anywhere) | `input.fps_lock.set` prescribes explicit curve model |
| Protobuf field numbers (pen toggle, macro Android wire) | `03` §5, `05` | JSON control plane; binary wire deferred |
| GCC intervals/defaults, PacerV2 queue sizes | `07` §2.3–2.4 | `media.bitrate.set` window, agent-side tuning |
| H.273 numeric id mapping in streamer code | `01` §1.2 | Named `bt601/bt709/bt2020` encodings |
| QoS push cadence | `07` §3.1 | 250 ms HUD / 1 s persisted `[PRESCRIBED]` |
| Transfer chunk/concurrency constants | `05` §3.3 | 256 KiB chunks, N=4 `[PRESCRIBED]` |
| Quick-connect code format/length/expiry | `08` §2.2 | Unimplemented claim; QR pairing only |
| Audio pin format (rate/channels/depth) | `04` §1.3 | Negotiated at runtime, 48 kHz/16-bit pref |

## 10. v11 control-plane inventory (35 types, `packages/protocol/src/v11-types.ts`)

| Family | Types | Guard |
|---|---|---|
| Media (4) | `color.config`, `bitrate.set`, `quirks.report`, `qos.stats` | `isV11MediaMessage` |
| Display/Privacy/WOL (8) | `display.topology.apply`, `display.virtual.create/remove`, `privacy.curtain.set/state`, `host.power.action`, `host.wol.send`, `healthd.status` | `isV11DisplayMessage` |
| Input (7) | `input.fps_lock.set`, `input.hotkeys.config`, `input.kbd.heartbeat`, `input.pen`, `input.macro.run`, `input.multitouch`, `keymap.vkplan.sync` | `isV11InputMessage` |
| Clipboard/File (10) | `clip.format_list/ask/confirm/block/text_change`, `file.ole_drop`, `file.parallel.init/chunk/ack/resume` | `isV11ClipboardMessage` |
| Audio (3) | `audio.privacy_mute.set`, `audio.dsp.config`, `audio.route.set` | `isV11AudioMessage` |
| Session (3) | `session.window.list`, `session.window.list.res`, `session.window.capture` | `isV11SessionMessage` |

Top-level: `isV11ControlMessage` + `V11_VALIDATORS` dispatch (35 entries),
`isV11MessageType`, `V11_MESSAGE_TYPES`. Tests: `test/v11-protocol.test.ts`.
