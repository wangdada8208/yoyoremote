# YoYoRemote v9 — Deep-REA Audit (Master)

> **Wave 2A synthesis** · 2026-12-10 · Agent `v9-rea-synthesis`
> **Inputs (Wave 1, all read in full):**
> [01-quic-webrtc-p2p.md](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/01-quic-webrtc-p2p.md) ·
> [02-hw-codecs-hdr.md](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/02-hw-codecs-hdr.md) ·
> [03-apk-dex-architecture.md](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/03-apk-dex-architecture.md) ·
> [04-native-tray-installer.md](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/04-native-tray-installer.md) ·
> [05-os-driver-abstraction.md](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/05-os-driver-abstraction.md) ·
> [06-v9-competitive-sla.md](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/06-v9-competitive-sla.md) ·
> baseline [re-deep-audit-v8.md](file:///data/seoul/projects/yoyoremote/docs/re-deep-audit-v8.md)
> **Method (inherited, unchanged):** strict clean-room static analysis only — REA providerless
> PE/Android inspectors + local `strings`/`objdump` + INF text + a purpose-written JADX-free DEX
> parser. No UU binary was executed, no driver loaded, no network traffic, no decompilation
> (REA deep providers Ghidra/Hopper/IDA/JADX/Kuna were **not configured** this wave — see §5.1).
> One token-shaped literal observed in `streamer.dll` is deliberately **not** reproduced (§5.2).
>
> **Tags:** `[OBSERVED]` directly in a REA record / binary string / INF / DEX structure ·
> `[INFERRED]` composition of observations · `[UNKNOWN]` not establishable statically here ·
> `PRESCRIBED` = v9 design prescription from the Wave-1 reports (not a UU claim) ·
> `[PUBLIC]` competitor vendor-doc claim (clean-room comparison only). Bundled-library strings
> prove *linkage*; enablement is claimed only where a config gate, SDP attribute, or call-site
> log string corroborates it. Gap IDs are section-local (`§2-G*`, `§4-G*`, …) — the three
> Wave-1 reports that number gaps (§2, §4) use disjoint schemes and are never merged.
>
> **Reading rule for §4:** YoYoRemote numbers are **gate targets**, not shipped measurements.
> Several §4 gates FAIL against the current tree by construction — that is the point of a gate.

**Contents:** §0 Master v9 Deep-REA Ledger · §1 GPU HW Codecs, HDR & WebCodecs Blueprint ·
§2 Real WebRTC P2P, STUN/TURN & `<50ms` Hot-Failover Blueprint ·
§3 Cross-Platform Native Tray, Installers & OS Bridges Blueprint ·
§4 Glass-to-Glass SLA (`≤16ms LAN / ≤35ms WAN`) & 5-Profile Weak-Network Scorecard ·
§5 Honest Remaining Unknowns.

---

## §0 Master v9 Deep-REA Ledger

### §0.1 Artifact identity (hash-anchored) `[OBSERVED]`

| Artifact | Bytes | SHA-256 |
|---|---|---|
| `streamer.dll` (UU 4.50 Windows streamer monolith) | 20,453,368 | `fa1af76d339a8b836c160f702dabe339685e13f30e02c27a71f1a6c231bd1324` |
| `GameViewer.exe` (Qt shell, FileVersion `4.50.0.6652`) | 79,692,280 | `c5a6f76bddab932b4c6ee69fe699cb74b3ac53f2564fcb8fff12cece0e27a093` |
| `StreamerCodecDetector.exe` (`--batch` probe) | 3,901,944 | `4753060befa2ff46c24767cb3276227029af22054fd2767c12ab1dda1c8b7e4b` |
| `streamer-config.json` (Windows bundle, 763 B) | 763 | `3c9b63db00cfe50ebce90aa8f4a3afc2dd7a3119876e80e15213185d72b8486a` |
| `uuyc_4.50.0.apk` (Android) | 28,691,774 | `cdd3e20f6165021a20bc8f48ecb1babcd06d3cc60026c59c959bf6b63c23a98f` |
| `classes.dex` / `classes2.dex` | 9,360,656 / 9,162,860 | `1934186b…818dc` / `093c461d…2edc0` |
| `lib/arm64-v8a/libstreamer.so` (24-export core) | 15,922,320 | `e7baea70a0ece1313a716b55d82740d81c4b8dc4eaf4dd32c4b320f766a81ee8` |
| `lib/arm64-v8a/libstreamer-jni.so` (53 `Java_*` shim) | 1,038,544 | `3433a806e845b32c88107d49d4783cf5fc3c9e795d8d63f2230d574a1904bbab` |
| `libinputmanager.so` / `libinputmanager_jni.so` | 96,400 / 328,184 | `876e5c53…` / `c0243e7a…` |
| `libnrdsign.so` (`JNI_OnLoad` only) | 7,632 | `2cd21437…` |
| `assets/streamer/streamer-config.json` (Android, 841 B — *different file* from Windows row) | 841 | `bfc7f1e68742d3e9251018290f765ad88c32c1343159552cf6306b01b05116f0` |
| `GameViewerLauncher.exe` / `GameViewerService.exe` / `cleanup_utils.exe` | 10,987,512 / 8,470,520 / 11,228,664 | `3b7cefd3…` / `0c3dcc3d…` / `994748ea…` (prefixes; full hashes in report 04 §1.1) |
| `$PLUGINSDIR` NSIS plugins (9 files, §3.1) | — | inventoried in report 04 §1.1 (`UURemoteHelper.dll` `1d2d25ce…`, `SimpleSC.dll` `1620cdf7…`, `AccessControl.dll` `1b4d25f2…`, `ShellExecAsUser.dll` `d5cfb7ed…`, `nsProcess.dll` `44c14f1e…`, `System.dll` `996645d7…`, prefixes) |
| `drivers/` (IddDriver, nevaudio, uuycinput(+mf), ViGEmBus) + `DriverHelper.exe` + `Nevaudiosdk.dll` | see report 05 §1.1 | prefixes in report 05 §1.1 |

REA CLI `rea@6.10.1`. Totals this wave: **83 unique full-length (67-char) `evidence_id`s + 1
truncated 59-char ID** (report 04, `cleanup_utils.exe` exports — kept verbatim in §0.2.4).
Report 06 mints no REA IDs (source-read synthesis). Shared IDs across reports 01/02
(`ev_0528ad31…`, `ev_ed7ce7ec…`, `ev_aa8f5af2…`) are the same records cited twice, not duplicates.

### §0.2 REA evidence ledger by Wave-1 report

#### §0.2.1 Report 01 — `streamer.dll` / `GameViewer.exe` transport (E1–E15)

| # | Operation | Target | `evidence_id` | Key result `[OBSERVED]` |
|---|---|---|---|---|
| E1 | `inspect-artifact` | `streamer.dll` | `ev_5058b0496d3cd9b78e3a5c61c3c65a0186cc55cc7e92223a6bc035413b44d0ab` (parent `ev_aa8f5af20b140952d927f30deffec712361fc3269c058c0ba19f8332fc25ffd9`) | PE inventory complete |
| E2 | `inspect-artifact` | `GameViewer.exe` | `ev_2b950109d396b563943416c15f2c9d98c6cdbd32f98ab09df68bc6b0eeb386ac` (parent `ev_b880dda17b065d98841aa3fc289d91d5d5b6a941e85c6075460de84affed9405`) | same posture |
| E3 | `inspect-pe-imports` | `streamer.dll` | `ev_322afef431c45b671a437da610102260d7caa261f0d0fb2b82bec35a3c176048` | 19 DLLs; WS2_32 (40 slots, 26 ordinal-only), `GetAdaptersAddresses`, bcrypt, Secur32 — **no QUIC/WebRTC DLL (statically linked)** |
| E4 | `inspect-pe-imports` | `GameViewer.exe` | `ev_fc4ad13fb6f3771b7042babe2e2c8136f22ccd0549aa24a49283b7c3b2758c2d` | 50 DLLs; `streamer.dll` with **exactly 1 function** (`ExchangeControllerInterface`); Qt5Network, WINHTTP, `BCryptDeriveKeyPBKDF2`, `CryptProtectData` |
| E5 | `inspect-native-exports` | `streamer.dll` | `ev_0528ad31aa079bc48c57c3495c7efed7a27e5ba09eb4fb9ac6acf80f198f87f1` (summary `ev_9897d75f60f2a86970f30dfa0f3ffc6af9d3ae9a2bb65c62924d51343bea6b33`) | 113 exports: 2 `Exchange*Interface` + 109 Intel `ctl*` + 2 GPU-preference |
| E6 | `inspect-native-exports` | `GameViewer.exe` | `ev_5667ea1886c9af183450be314dbfcaed41385bab035adaa6328fdc6a1674471d` | 0 exports |
| E7/E8 | `inspect-pe-resources` | `streamer.dll` / `GameViewer.exe` | `ev_8b763dbfdb3c2e442a9e8aef59f60ec418dd07ef4a9c362364c8215de26ac690` / `ev_85e84acb817bbec0449772a3ff07131ce0e0275615238adad1785f60e555d93c` | manifest-only vs icons/dialogs + version `4.50.0.6652` |
| E9/E10 | `inspect-binary-hardening` | both | `ev_ed7ce7ecc7ba7ca0a44b9ce9a85945e629d841b1cc6a4efa1d4c86c4eee401ce` / `ev_c2e333dc319b73c9c40e7c08cddfd40c0162067667e0a7c84f4652f801e81d1a` | ASLR/HighEntropyVA/NX on; ForceIntegrity + guard_cf off, CFG instrumented; Authenticode present. (First GameViewer run failed `resource_constraint` at the 64 MiB default vs 79.7 MB file; re-run at 256 MiB — both facts recorded in report 01.) |
| E11/E12 | `inspect-pe-certificates` | both | `ev_29e344d0f4d1f7e13f49d651d26f4ffd330fe671f8cff29e3c4611f9ef607cd1` / `ev_4dda8d3699a8e07bb309a4204cc99eadae4e849b1de879cb03c17a960efd9e12` | 1 PKCS#7, SHA-256/RSA, DigiCert G4, leaf NetEase (Hangzhou) |
| E13/E14 | `inspect-pe-load-config` | both | `ev_c7b2a2bc6c15cf8a5243543ecfcb25d7b9ccde0b230d79833c09bb8368e53986` / `ev_babe7d62d385c0c6d6ec86e8900973374e2949873d4ec9a6028c462fe014cca3` | 2 TLS callbacks; GuardFlags=256 (CF instrumented only) |
| E15 | `strings`/`objdump` (local) | both | scratch `/tmp/opencode/v9-01-rea/` | streamer 99,766 ASCII + 1,235 UTF-16LE lines; GameViewer 224,528 + 4,098. Census: streamer `webrtc` 736, `quic` 94, `stun` 83, `candidate` 158, `sctp` 88, `kcp` 62, `punch` 44; **GameViewer `webrtc` 0, `ngtcp2` 0** |

#### §0.2.2 Report 02 — HW codecs / HDR (`streamer.dll`, `StreamerCodecDetector.exe`)

| # | Operation | Target | `evidence_id` | Key result `[OBSERVED]` |
|---|---|---|---|---|
| E1 | `inspect_artifact` | `streamer.dll` | `ev_aa8f5af20b140952d927f30deffec712361fc3269c058c0ba19f8332fc25ffd9` (substep `ev_c2b066758f989ba76f32f5c80f0b96feb650d099a0f315f72cdcc384bc35441f`) | SHA-256 verified |
| E2 | `inspect_artifact` | Detector.exe | `ev_e6d419cd1f3abcb54520bb26b95a6f1d80e0de7ed676f761f7d93357433c9e31` (substep `ev_5bc9aa20329f8f5d99cb0d051862f7156ba77fff53cb6048c84fb93d3a049f39`) | verified |
| E3/E4 | `inspect_pe_imports` | `streamer.dll` / Detector | `ev_1b3a0da4ba17a1c298af9afa05872a83bbcf9f88a6dd495ae4d2b13037f131d3` / `ev_6979c95ac3a7f5a273ce9aedc1cd99df372383799ca3da3ede1e49fc516abf38` | 19 DLLs/419 imports vs 12/176; **0 delay-imports; no vendor codec DLL statically imported** (only `D3D11CreateDevice`/`CreateDXGIFactory1`) |
| E5/E6 | `inspect_native_exports` | `streamer.dll` / Detector | `ev_0528ad31aa079bc48c57c3495c7efed7a27e5ba09eb4fb9ac6acf80f198f87f1` / `ev_0d5860a7ce2e0992217b970c2d18b327753890d3e506cdedd2c0b7bb0e5d894c` | 113 exports (incl. 109 Intel `ctl*` — display/EDID, **not** encode) vs 0 (console probe) |
| E7/E8 | `inspect_binary_hardening` | both | `ev_ed7ce7ecc7ba7ca0a44b9ce9a85945e629d841b1cc6a4efa1d4c86c4eee401ce` / `ev_559ece5ff71c45c3d9935722c18a8c91ddf9f69e92e6069c2f0fd47940072fab` | ASLR+HEVA+NX; force-integrity/guard-CF off |
| E9/E10 | `inspect_pe_resources` | both | `ev_868736f6042dc31bf1b1829bdd7eb1ed02831cb9ffff4633d839c57055cd642c` / `ev_10ac9a84472c439bd079321aeac334dc7784a3455f4d5507b8156b6f0339ceb5` | RT_MANIFEST only, each |
| E11/E12 | `inspect_gpu_code_objects` | both | `ev_3ccf7f608c8e28ff61aed6f148a260ee6efc70154785b14778ac22d221c7b111` / `ev_e93f81a07bb1a421ad6bb8ffdcffc67ad3673f88b0e5d0f72d2d8904c63fbdb9` | **0 CUDA/HIP objects** — encode via driver APIs, not embedded cubin |
| — | `search` | both | *(failed, no ID)* | `provider_unavailable` (Ghidra/Hopper/IDA/Kuna unconfigured); string evidence is `strings`-extracted, cross-checked vs E3–E6. Scratch: `.re/evidence/v9/scratch-02/` |

#### §0.2.3 Report 03 — Android DEX/JNI (APK + `libstreamer.so`/`libstreamer-jni.so`)

| # | Operation | Result | `evidence_id` |
|---|---|---|---|
| E1 | `inspect-apk-signature` | PASS v1+v2+v3, single signer `CN=LiZiQi/O=netease/ST=GZ`, cert SHA-256 `bd6a3a04…4924`, serial `1282E221`, 2022-07-13→2047-07-07, v3 `min_sdk=24`. REA does **not** cryptographically verify — identity/integrity only | `ev_fbacd8d68a378876752f0385c60c67dd9d6fc110aa9d4f69aa435c2c722d03f7` |
| E2 | `inspect-artifact --detail summary` | 6,761 entries; manifest graph 2,148 nodes/2,306 edges; signing-block gap 1,889 B @ 28,518,559 | `ev_c6fa2e589afad4487e9583f35f4cc8462ff9775a4cc762ffa316aefa2a4544bd` (parent `ev_81df6637231c61603620a9a364217c839bf2a4dfe7ae34532ef128ca0a8815c8`, inventory `ev_a11c4e873c48e34c6070b0b55e3a12ec2692551f4a8cfc616529289f0eca6dbe`) |
| E3 | `inspect-native-exports libstreamer.so` | **only 24 exports** (§3.7) | `ev_462c02ef4c4ae00c880bbfd971b269c58aa8d1cef39fc3d204bff71ad7755ad9` |
| E4 | `inspect-native-exports libstreamer-jni.so` | 2,189 rows; **53 `Java_*`** + 76 demangled `streamer_*` | `ev_2eb714432afe0a6f93f3efea095d4f2e894934715323c6e0886768de28ffb5bc` |
| E5 | exports `libinputmanager.so` / `_jni.so` | 90 / 514 rows; 0 / 4 `Java_*` | `ev_6affa602c3aecd6932cc99b5fd887571b98507da62af9f97946dcbc24e0a0e7e` / `ev_4d824700a50e797edfcae0aead48b9a7c43fd1b8b09c02cc7655fff64fb5456b` |
| E6 | exports `libnrdsign.so` | 1 export (`JNI_OnLoad` `0x5138`, 800 B) | `ev_3e6b96d33690fece0e08115885ff93abd8a2f7a191322fcf6e12345859065dac` |
| E7 | **Custom DEX parser (JADX-free)**, local method | **17,792 defined classes** (classes.dex 8,980 + classes2.dex 8,812), 576 native-declared methods (70 app/WebRTC), 97,711 distinct strings. All `com.remote.streamer.*` (342) in `classes2.dex`; `classes.dex` = SDKs. R8 present; JNI classes kept unobfuscated | local SHA-256s (§0.1) — not REA |
| E8 | Binary-manifest UTF-16LE string-pool scan | `LEANBACK_LAUNCHER`, gamepad feature observed; activity↔filter binding **not** decoded | `AndroidManifest.xml` 54,336 B `418bfc63…5d9` |

#### §0.2.4 Report 04 — `$PLUGINSDIR` NSIS plugins, Launcher/Service/cleanup (+ GameViewer/Uninstall context)

`$PLUGINSDIR` inventory `[OBSERVED]`: `AccessControl.dll, LogEx.dll, ShellExecAsUser.dll,
SimpleSC.dll, System.dll, UURemoteHelper.dll, modern-wizard.bmp, nsDialogs.dll, nsProcess.dll`
— stock NSIS set + one vendor plugin (`UURemoteHelper.dll`). `LogEx`/`nsDialogs` inventoried,
not REA-inspected (assumed stock `[INFERRED]`).

| Binary | Op | `evidence_id` | Headline `[OBSERVED]` |
|---|---|---|---|
| UURemoteHelper.dll | exports | `ev_0b178e0e7f487a0ef4c80dd5d74a5089f2ed369808c1966ad394cd8004cff765` | 3: `GetShortcutTarget`, `RegexMatch`, `SetShortcutAumid` |
| UURemoteHelper.dll | imports | `ev_c0cfd7e2a10a3c33cd4dd66708006b3118bc4ebd2fad23ccd2da3bb671588756` | `SHELL32!SHGetPropertyStoreFromParsingName`; ole32; MSVC regex |
| UURemoteHelper.dll | resources | `ev_29b4e5e4409c0357fcc77b05275895ecaec061b14288ef8f28c0c70667e3cb2b` | 1 (manifest) |
| UURemoteHelper.dll | hardening | `ev_cfd43e8eaa32befb58a0dc23d6eec4823d44ef0d84388c27b247b7ee3c0a9b7e` | ASLR+NX+CFG on; **no Authenticode** |
| SimpleSC.dll (Delphi) | exports | `ev_a15b9c5d2b565a5cd18e89f51c7b633ff794c5cd9e0642e40782dbcb309535f4` | 34 exports — full SCM wrapper (§3.2) |
| SimpleSC.dll | imports | `ev_331ac25595ed9609defae914ded3ce12f88b27e2fe06060d65f8ab2e91714a21` | ADVAPI32 SCM+LSA; Delphi RTL |
| SimpleSC.dll | resources | `ev_602af61186fa81473fdf69758c52f4a67ac44c6daf283806922c954f7dc3fe25` | 14 (`DVCLAL`/`PACKAGEINFO` = Delphi) |
| SimpleSC.dll | hardening | `ev_f1ed3ce667c468c956de4bab87fd712226da768e92a80b0328397a850bf29ab7` | **ASLR off, NX off, no Authenticode** (legacy debt — do not copy) |
| AccessControl.dll | exports | `ev_70d3e4c41f3a1a9c04c972409dbddaacf48a17af237934393eba5e52e8868cc5` | 25: `Grant/Deny/Revoke/Set/ClearOn{File,RegKey}`, `NameToSid/SidToName`, owner/group |
| AccessControl.dll | imports | `ev_e882e59a93208ca12a28373778963c863f1873c09b719b4c1223576bfb080575` | `SetNamedSecurityInfoW`/`GetNamedSecurityInfoW`/`SetEntriesInAclW` |
| AccessControl.dll | resources | `ev_3fc6bb5598e5831748fcc119b3b4acfc8ae542a7b2f6fca30f8bea76eb3a8c78` | 0 |
| AccessControl.dll | hardening | `ev_ae468147d11713d4f44227f09bdf26733fa1fbb6703d31716ddd4a25253d8dc7` | ASLR/NX off; Authenticode present |
| ShellExecAsUser.dll | exports | `ev_e9beaa0a31bfeed16633621cb3b00a6b2ec05052a5572a51f57cb26665a0808b` | 1: `ShellExecAsUser` |
| ShellExecAsUser.dll | imports | `ev_b4a2a2198a8b9064487717818352b2d6a70f6c0f64260fbba01a7f6a502c8fd2` | hidden window class + `ShellExecuteW`; wide `NSIS_DESKTOP_LAUNCH_CLASS` |
| ShellExecAsUser.dll | resources / hardening | `ev_7b39663289c1492e6c40e4e5d1ba10c66048d47138622361c51f2e38d578b748` / `ev_8814f604752bf852a6a30a40532f0c00482b50c731aa72bb48be8548d6443e2b` | manifest only; ASLR+NX+Authenticode |
| nsProcess.dll | exports / imports | `ev_319c7559dc376427600392e611978d403a38daad5b9faae914f8468dfb424bba` / `ev_72573e002eb6703241116e36cac8806aef695c8fb21c39a35d73d43acdfe3eb3` | 4: `_FindProcess/_KillProcess/_CloseProcess/_Unload`; `TerminateProcess` |
| System.dll | exports | `ev_7c00688232ecb688040c4fa54a77acf5e789436c30c533395b59276868bc2757` | 8 stock NSIS: `Alloc, Call, Copy, Free, Get, Int64Op, Store, StrAlloc` |
| GameViewerLauncher.exe | imports | `ev_951f651e0b84e33ac55e269252607b4c9f0c8a34aa4a922ee2eb0b759dd60566` | USER32, ADVAPI32, WTSAPI32, `WinVerifyTrust` |
| GameViewerLauncher.exe | exports / resources / hardening | `ev_66157bb08334bb354e1b9fc0fe6b83cbc2ade526925551432a627f6f00c07d92` / `ev_ddf7ccf6b2d4d06407fb248a5a6bda758b776d9b2583a8b7ef3ed58ff47d6158` / `ev_c520e97745f225fe56bbaa10afe5018562c593557f7f24c3de7e515f476b675a` | 0 exports; 12 res. (`IDI_LOGO`, 9 images); ASLR+NX+CFG+Authenticode |
| GameViewerService.exe | imports | `ev_fa874f9ce3b8121404c7b2b92f17afe96c367a3c9cbe38c43edbc97e3984de70` | SCM dispatcher/handler, `CreateProcessAsUserW`, `DuplicateTokenEx` |
| GameViewerService.exe | exports / resources / hardening | `ev_d4ab2fd6b8a09ae695fcf4103f9077412d9ce89ef9d65f5efbec8a4a3463a4cc` / `ev_a0d867ea1ba58f6e95ffa176654d1a4ffff4016ee2a10f6572eba2ad42029e9e` / `ev_d619fdca6cf9719630c78bc7724a67d8a14b1454048d000fbbb7f90438fbf397` | 0 exports; same icon set; modern hardening |
| cleanup_utils.exe | imports | `ev_91276d5883e21fabbb90d3cedffa452e1a7989a1d3a9f20cd4db264ef73a8b6e` | Launcher superset + `LoadUserProfileW`, `MiniDumpWriteDump` |
| cleanup_utils.exe | exports / resources / hardening | `ev_f0d8517611f320b864dbb3fcb55b8c821b2fff3a3433803dab4689bf` *(59-char truncated ID as recorded in report 04 — kept verbatim)* / `ev_890117a6407ad627702a5bf294d4e949d8deab8f618a18951c5ad56e8521e199` / `ev_76d09083aaefc655bff85ee2753e62be49de7e9a1ee689f64a98c732aa3553d7` | 0 exports; manifest only; modern hardening |
| GameViewer.exe (context) | imports | `ev_b499c6150a63431cf465eafc5d0836cf74065d22ff4546fd786b88c0ba1c77ba` | **`SHELL32!Shell_NotifyIconW`**; `SetCurrentProcessExplicitAppUserModelID`; Qt5Widgets/Core |
| Uninstall.exe (context) | imports / resources / hardening / exports | `ev_afe64635b44fbebbb7d2f9af3db7a63494c23153f73aaff99a3bd72fdf468a28` / `ev_c7090859158ccef58357235a1e3be9b6e4f248d6fa27bd9ac3324f4b1ae64fa3` / `ev_be3034d7b249f4579f472737aaf437731e0d8809ce8b1fa5c4c63cb6c05c833c` / `ev_b0405333008479ea424b2b6c447910258727a9dde94318818662ade79fd5393e` | stock NSIS stub; 17 res.; ASLR+NX+Authenticode, no CFG; 0 exports |

#### §0.2.5 Report 05 — Drivers (`drivers/` + `Nevaudiosdk.dll`)

| # | `evidence_id` | Operation | Subject | Key result `[OBSERVED]` |
|---|---|---|---|---|
| E1 | `ev_634fd805b090113e755d6292f7cf9b983d975a80d616f08bf1ebc03f1cdb4677` | exports | `Nevaudiosdk.dll` | 5 exports, **all ordinal-only** (names null) |
| E2 | `ev_4f9f24c10931c26ba54bd348d6a730014481bad0917002b9a560f8228509f7a9` | exports | `GameViewerIddDriver.dll` | exactly 1: `FxDriverEntryUm` |
| E3 | `ev_e6c9872773dada4b766e107f4c119acc8018e9600c13388bc4a735557d807ee4` | imports | `Nevaudiosdk.dll` | `CreateFileW+DeviceIoControl`, `SetupDi*/CM_*`, `CoCreateInstance`, `BCrypt*/CRYPT32` |
| E4 | `ev_b279f0ce94eb5d9cf2541858e2c1f21f9451608a70de69a4ec1d2de0f9c4b729` | imports | `GameViewerIddDriver.dll` | `CreateDXGIFactory2`, `D3D11CreateDevice`, MMCSS `AvSetMmThreadCharacteristicsW` |
| E5 | `ev_b4a4a3121e9ed7ab78ba33dac647eada3207e3a9f70924b2e366974878e59bb5` | imports | `DriverHelper.exe` | `SetupUninstallOEMInfW`, `UpdateDriverForPlugAndPlayDevicesW`, SCM, token, `WTSGetActiveConsoleSessionId` |
| E6 | `ev_d6e5369123e5e21d89b7dea410e97066ba185b6db5d8af67a6171619d4ba9c84` | imports | `nevaudio.sys` | PortCls miniport + MDL pin path + `BCryptVerifySignature` |
| E7 | `ev_4c7f6d1afe70b7ed6a242cfab4337c3b2c5b3044f8e0fe749e49a430bd0718e0` | imports | `uuycinput.sys` | IOCTL-to-lower-stack, registry/file, worker thread; **no** `Vhf*` import (runtime/lower-stack resolve `[INFERRED]`) |
| E8 | `ev_5fc32d18c6b1732f6f0e066fee0252873825dd19ac3287b4bd300cd27559e323` | imports | `uuycinputmf.sys` | 7 funcs only — thin mouse-filter shim |
| E9 | `ev_19516f0c53cb0ff16b7e97468c02f25b366de2b92c8c8efefc05150e62ec4d6f` | imports | `ViGEmBus.sys` | `ntoskrnl`/`HAL` (38 funcs, incl. `SeTokenIsAdmin`) |
| E10/E11 | `ev_4a98b66b02fd9686a64948b5c511440099784a1cb9d14e24a0d5621fb98cb827` / `ev_fcd8ee78fba1b9b2f7f73f0d11f3d32276931d97b5b40c45399736f9ffd051fc` | hardening / certs | `Nevaudiosdk.dll` | ASLR/HEVA/NX on; Authenticode present (not verified) |

`rea analyze` ×7 → `provider_unavailable` (recorded honestly, no fabricated IDs). INF inventory
in report 05 §1.1/Appendix A (UTF-16LE except ViGEmBus UTF-8/BSD-3).

#### §0.2.6 Report 06 — SLA / competitive spec

No REA `evidence_id`s (normative synthesis from v8 + [report 06](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/06-v9-competitive-sla.md) source reads of
`v8-codec-fec.ts`, `benchmark.ts`, and live send/decode paths). Competitor cells carry
`[OBSERVED]`/`[PUBLIC]`/`[UNKNOWN]` labels; no competitor latency number is a measured claim of this audit.

### §0.3 Exact v8 `[UNKNOWN]` items → v9 verdicts

v8 §4.2 is the baseline. Only domains covered by Wave-1 reports 01–06 can move; all other v8
unknowns **carry forward unchanged** (§5.3) and must not be read as resolved.

| v8 `[UNKNOWN]` (domain) | v9 verdict | Evidence (this wave) |
|---|---|---|
| **QUIC channel role** — media vs signaling/tunnel; `test_quic_enable*` (03 streaming) | **RESOLVED** `[OBSERVED]` | `a=x-uuremote-quic` SDP attribute + `QuicDataChannel`/`QuicConnectionInternal` RTTI + ngtcp2 1.10.0/quictls strings: **QUIC carries DataChannel streams (one stream per DC `sid`); video/audio stay RTP/SRTP over ICE** (§2.3). Gated by `quic_enabled=`/`test_quic_enable1/2=`. 0-RTT/migration/DATAGRAM *use* remains `[UNKNOWN]` (linked, no usage strings). |
| **Per-vendor (codec×chroma×depth) HW matrix; AV1/VP9 HW-enable bit** (03) | **RESOLVED for Windows PEs** `[OBSERVED]` | NVENC/QSV/AMF H.264+H.265 encode + NVDEC/oneVPL/AMF/D3D11 decode, OpenH264 SW fallback; **no HW AV1-encode class** in either PE; VAAPI/VideoToolbox/MF = bare tokens only (§1.1–1.3). Numeric preset/GOP/VBV immediates remain `[UNKNOWN]` (§5.2). |
| **`set_max_decoder_cap` numeric source; controller HDR rendering ownership** (03) | **PARTIALLY RESOLVED** | Key + Android config entry (Lenovo TB371FC) confirmed in both Windows/Android `streamer-config.json` + `hdr_meta` struct + scRGB→P010 + SPS-VUI rewrite (§1.5–1.6); numeric cap value and on-wire `hdr_meta` framing remain `[UNKNOWN]`. |
| **Cursor shape wire format** (03) | **PARTIALLY RESOLVED** | Android C++ `OnCursorChange` exists with **no DEX/JNI method** — cursor events bypass the Java surface (§3.7); pixel/cache-id/animation wire format still `[UNKNOWN]`. v9 keeps its own `CURSOR_SHAPE` (§1.8/§4.3). |
| **`Exchange*Interface` vtable/signature** (03) | **PARTIALLY RESOLVED** | Sole GameViewer↔streamer bridge proven (1 import, E4); Android `Exchange*` @ `0xbfc76c/0xbfc788` (28 B getters `[INFERRED]`). Vtable layout/version + dlopen-vs-linktime remain `[UNKNOWN]`. |
| **Android package/JNI/class table (jadx-blocked); gyro/radial-menu existence** (09) | **RESOLVED** (JADX-free) `[OBSERVED]` | Custom DEX parser: 17,792 classes, exact controller/controlled hierarchies, 576 natives (§0.2.3, §3.7). **Negative resolutions:** no `MouseMode` enum class_def (modes are ability-gated strings), no `Tv*Activity` class_def, no `PeerConnection` Java classes, no app gyro-mapping class. Method bodies / gesture tables / `InputManagerImpl` injection path / capability-JSON schema / `cc/L3` DTO layouts / TV↔`LEANBACK_LAUNCHER` binding / encrypted-DEX contents remain `[UNKNOWN]`. |
| **Tray location** (implicit in v8 host-stack row: tray/service/launcher undifferentiated) | **RESOLVED — correction** `[OBSERVED]` | Tray lives in **`GameViewer.exe`** (Qt `QSystemTrayIcon` + `Shell_NotifyIconW`, `ev_b499c615…`). `GameViewerLauncher.exe`/`GameViewerService.exe`/`cleanup_utils.exe` have **no** tray imports/strings — they are launcher / SCM service / uninstall helper (§3.2). Any v8-era assumption otherwise is retired. |
| **NSIS installer plugins & service registration** (10/05) | **RESOLVED (plugins); PARTIALLY (script)** | `$PLUGINSDIR` fully inventoried with per-plugin exports/imports/hardening (§0.2.4, §3.1); SimpleSC SCM surface proven. NSIS *script text* (exact start type, account, failure delays, firewall steps) was not among assigned targets → `[UNKNOWN]` (§5.2). |
| **`cleanup_utils` residual-cleanup scope** (10) | **RESOLVED** `[OBSERVED]` | `--check-nevaudio`, `--skip-uninstall-survey`, `logoutForUninstall*`, `ForceRemove/NoRemove`, user-profile hive cleanup (§3.2). |
| **Driver capability classes; LifecycleHelper shape** (06) | **RESOLVED as classes; IOCTLs still `[UNKNOWN]`** | IddCx UMDF display, PortCls virtual audio (speaker+mic-array), VHF raw-PDO + mouse filter (`VID_5E2A/PID_71B4`), ViGEmBus (third-party, SYSTEM_START), `DriverHelper` L3 assess/plan/act/probe(F24) lifecycle `[OBSERVED]` (§3.5). Exact IOCTL numbers/payloads, KS formats, EDID bytes, report IDs, SDK ordinal names, `.sig` format remain `[UNKNOWN]`. |
| **Healthd port/token/schema; SAS injection; `.sig` path** (05 daemon stack) | **CARRIED** (not in Wave-1 scope) | Report 04 notes `GameViewerHealthd.exe` exists but was not inspected; SAS mechanism still `[UNKNOWN]`. v8 dispositions stand (no `sendSAS()` promise pre-disassembly). |
| CLI/IPC exit codes, terminal mux, guest-assist lengths/schemas, file-transfer constants, RemoteApp payloads, UU wire crypto/SSO/CIDR/watermark (01/02/07/08/11/12) | **CARRIED unchanged** | Outside Wave-1's six reports. v8 §4.2 rows apply verbatim (§5.3). |

### §0.4 Headline corrections vs v8 (read these first)

1. **All WebRTC is in `streamer.dll`; `GameViewer.exe` is a thin Qt shell** (zero `webrtc`/`ngtcp2`
   strings; single `ExchangeControllerInterface` import). Relay *permission* (entitlement) lives in
   the shell; relay *mechanism* lives in streamer (§2.1).
2. **QUIC = DataChannel transport, not media plane.** Negotiated per session via `a=x-uuremote-quic`
   alongside `a=x-uuremote-mix-kcp`; SCTP is the third option. UU failover is **ICE-restart-based**
   (two-level possible/force auto-switch + flap guard) — there is no make-before-break standby in UU,
   which is precisely the gap v9's `<50ms` design exploits (§2.5, §2.7).
3. **Vendor codecs are dynamically loaded, never statically imported.** Both Windows PEs import only
   `D3D11CreateDevice`/`CreateDXGIFactory1` from the D3D11/DXGI stub pair (0 delay-loads);
   `nvEncodeAPI64.dll`, `libmfx*/libvpl*`, `amfrt64.dll`, `nvcuvid.dll` are resolved at runtime.
   The 109 `ctl*` exports are Intel display control, **not** QSV encode (§1.1).
4. **Android JNI lives in `libstreamer-jni.so`, not `libstreamer.so`** (24-export core vs 53 `Java_*`
   shim). v8 report 09's "`libstreamer.so` exports" list actually enumerates the shim (§3.7).
5. **Tray is in `GameViewer.exe`, not the service/launcher** (§0.3). Installer hardening debt is
   real (SimpleSC ASLR/NX off, no Authenticode) while payload EXEs meet the modern bar — v9 must
   meet the payload bar (§3.4).

---

## §1 GPU HW Codecs, HDR & WebCodecs Blueprint

*Source: [report 02](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/02-hw-codecs-hdr.md). UU = Windows PEs only;
VAAPI/VideoToolbox rows in §1.8 are v9-new prescriptions, explicitly not UU parity.*

### §1.1 What the Windows binaries are `[OBSERVED]`

`streamer.dll` embeds WebRTC (`VideoEncoder`/`VideoDecoder` factories, RTP/RTCP, FlexFEC),
FFmpeg `libavcodec` (`dxva2_h264/hevc/av1/vp9.c`), and OpenH264 (`CWelsH264SVCEncoder`).
`StreamerCodecDetector.exe` is the same native core as a standalone console probe
(`Usage: StreamerCodecDetector --batch <impl> <device_id> <adapter_id>`).

**Single most important structural fact:** neither PE statically imports `nvEncodeAPI64.dll`,
`nvcuvid.dll`, `libmfx*`, `libvpl*`, `amfrt64.dll`, `mfplat.dll`, or `d3d12.dll` (E3/E4, 0 delay-loads).
All vendor SDKs are **dynamically resolved** (`LoadLibrary`/`GetProcAddress`; dozens of
`failed to get <fn> function address` strings). FFmpeg `vaapi` appears once as a bare token in
streamer and zero times in the detector; `VideoToolbox` tokens are bare enum-like hits (1–4) with
no `VTCompressionSession*`/`libva`/`VAProfile` strings; Media Foundation is absent entirely
(`MFStartup`/`IMFTransform` = 0 hits). `[INFERRED]` These are shared cross-platform enum/FFmpeg
remnants, **not live VAAPI/VideoToolbox/MF paths in the Windows build**.

### §1.2 Encoder matrix (UU 4.50, `[OBSERVED]`)

| Impl | Class (RTTI) | Dynamically loaded SDK | Codecs evidenced |
|---|---|---|---|
| NVIDIA NVENC | `NvEncD3D11Encoder` | `nvEncodeAPI64.dll` (≥8.0 gate: `driver NVENC API version {}.{} < minimum 8.0, falling back…`); full `nvEnc*` surface incl. `RegisterResource/MapInputResource`, `GetEncodePresetConfig{Ex}`, `ReconfigureEncoder` | H.264 + H.265 (per-codec 10-bit/444 gates, §1.4); **no AV1-encode evidence** |
| Intel QSV/oneVPL | `QSVD3D11Encoder` (`QsvD3D11InputFrame`/`DxgiExternalFrame`) | `libmfxhw64.dll`, `libmfx64-gen.dll`, `libmfx.dll`, `libvpl.dll`, `mfxplugin64_{hw,sw}.dll`; registry `Software\Intel\MediaSDK\Dispatch` | H.264 + H.265; AV1 encode **not evidenced** |
| AMD AMF | `AMFD3D11Encoder` | `amfrt64.dll` (`tamfrt64.dll` in detector = truncated-string artifact `[INFERRED]`) | `AMFVideoEncoderVCE_AVC`, `AMFVideoEncoderHW_HEVC`; AV1 **not evidenced** |
| Software | OpenH264 (`CWelsH264SVCEncoder`) | statically linked | H.264 only `[INFERRED]` (no x265/SVT/rav1e strings) |
| VAAPI / VideoToolbox / MF-MFT | — | — | **No live path in these Windows PEs** (bare tokens only) |

Per-vendor caps are **probed, not assumed**: NVENC explicitly rejects (`does not support 10-bit/YUV444,
codec=…`), AMF clamps to HW maxima (`exceeds hw max {}, clamp…`), oneVPL rejects unsupported tuples
(`does not support requested codec={} chroma={} bit_depth={} size={}x{}`). All three share the pre-set
`D3D11Allocator` per adapter; a shared `SetRate`/reconfigure loop logs
`encoder rate controller decision target bps:{}->{}, max bps:{}->{}, actual fps:{}, …`.

### §1.3 Decoder matrix (UU 4.50, `[OBSERVED]`)

| Impl | Class | Mechanism | Codecs |
|---|---|---|---|
| NVIDIA NVDEC | `D3D11NvDecVideoDecoder` (+`CudaVideoFrameMapper`) | `nvcuvid.dll`+`nvcuda.dll`: `cuvidCreateDecoder/ParseVideoData/DecodePicture/MapVideoFrame64`, `cuD3D11GetDevice` | H.264/H.265 |
| Intel oneVPL | `OneVplD3D11VideoDecoder` | `libvpl.dll` set; keyframe-gated `DecodeHeader` logging | H.264/H.265 |
| AMD AMF | `AmfD3D11VideoDecoder` | `amfrt64.dll`: `AMFVideoDecoderUVD_H264_AVC`, `AMFVideoDecoderHW_H265_HEVC` | H.264 + H.265 |
| D3D11VA/DXVA generic | `D3D11H264Decoder`, `D3D11H265Decoder` (`win\dxva\…`) | `ID3D11VideoDevice/Context` family; `GetVideoDecoderProfile/Config` enumeration | H.264+H.265 explicit; AV1/VP9 via FFmpeg `dxva2` tokens `[INFERRED]`-only |
| Software | `OpenH264Decoder`, WebRTC `H264DecoderImpl`, FFmpeg `h264dec/hevcdec` | — | H.264 (+H.265/AV1 SW `[INFERRED]`) |

Fallback is a `VideoDecoderSoftwareFallbackWrapper` with logged restarts
(`chroma format {} -> {} … restart decoder`, `decoder config changed need to recreate nvdec decoder`).

### §1.4 Pixel formats: NV12 / P010 / YUV444 `[OBSERVED]`

Negotiated axes `chroma_sampling` (420/444) + `bit_depth`/`bit_depth_minus8` (8/10) are first-class in
session start, frame-config changes, support logs, and probe rows. D3D11 surfaces: `NV12` (=420/8),
`P010` (+`NV12A`/`P010A`, `AYUV`) (=420/10, MSB-aligned 10-in-16 `[INFERRED]` mapping), I444 buffers
(=444, planar `yuv444p{,10le}` family). Named compute shaders: `bgra/rgba to nv12`, `rgba/scrgb to p010`.
444 streams require an I444 plane (`stream chroma is 4:4:4 but the decoded buffer has no i444 plane;
dropping pixel frame`); the detector carries `h264_requires_420_8bit` — H.264 444/10-bit combos are
gated out at probe time `[INFERRED]`. No streamer-custom `P210/P216/Y410` evidence.

### §1.5 Low-latency RC / GOP / B-frames: control surface `[OBSERVED]`, values `[UNKNOWN]`

- **NVENC:** preset-config query + reconfigure logging (`target bps, max bps, fps, vbv, quality, preset`);
  create log carries `vbv/avg/max/async/split_mode`. Exact preset enum (P1…P7 vs legacy tune) `[UNKNOWN]`.
- **QSV/oneVPL:** `LowDelayBRC`, `MBBRC`, `LowPower` (tried, then **disabled on HEVC rejection**),
  `CodingOption{,2,3}` tokens, rate-reset logging.
- **AMF:** HEVC property surface (`HEVC_GOP_SIZE`, `HEVC_RATE_CONTROL_METHOD`, `HEVC_TARGET/PEAK_BITRATE`,
  `HEVC_VBV_BUFFER_SIZE`, `HEVC_QUALITY_PRESET`, `HEVC_ENABLE_VBAQ`, …); AVC-side property names largely absent.
- **Generic:** `WebRTC-KeyframeInterval`, `sps-pps-idr-in-keyframe`, `force idr frame encode`.
- **B-frames:** **no** streamer-custom B-frame count string exists. Zero/low-delay is `[INFERRED]` from
  `realtime/ultra-low-latency` tokens + `LowDelayBRC` + preset path; literal "B=0" is `[UNKNOWN]`.
  v9 therefore **prescribes** B=0 explicitly (§1.8) rather than claiming UU's integers.
- **Cross-adapter:** `[CrossAdapterBridge]` (62 hits) + D3D11↔D3D12 fence interop via dynamically
  resolved `D3D12CreateDevice` — zero-copy capture≠encode adapter path with staging fallback.
  v9: optimization only, never a correctness requirement.

### §1.6 Capability detection: `StreamerCodecDetector --batch` `[OBSERVED]`

1. streamer spawns `"{path}" --batch <impl> <device_id> <adapter_id>` (pipe/process handling;
   adapters probed concurrently `[INFERRED]`).
2. `BatchProbeForAdapter(GPUDevice) → vector<VideoCodecCapability>`; D3D11-init gate
   (`BATCH_ERROR,failed to init D3D11 for adapter {}`; only `d3d11_init` is a literal stage name).
3. Real instantiation per combo: `TestEncoderCombo(adapter, D3D11Allocator, VideoCodec, ChromaSampling,
   BitDepth, w, h, bitrate)` / `TestDecoderCombo(…)` template the actual `NvEnc/QSV/AMF` encoder and
   `NvDec/oneVPL/AMF/D3D11` decoder classes — a listed-but-broken combo fails the probe.
4. Wire format (comma-separated, note literal `decoder=` even for encoder rows):
   `BATCH_DIAG,decoder={},decoder_name={},codec={},codec_name={},chroma={},chroma_name={},bitdepth={},size={}x{},stage={},result={},error={},error_category={},error_message={}` then `BATCH_DONE`.
5. Consumer discards partial output wholesale (`output missing BATCH_DONE, discarding`), caches to
   `encoder/decoder_codec_capability_cache.json`, and walks adapters (`trying next adapter`).

**`streamer-config.json` semantics `[OBSERVED]`:** `disable_h265_codec` = controller-role + Windows +
GPU-regex denylist (`GTX\s*6`…`GTX\s*9`, `GT\s*6`…`GT\s*9`, `NVIDIA\s*QUADRO`) ⇒ H.265 disabled for those
*viewing* endpoints `[INFERRED]`; `set_max_decoder_cap` = Android Lenovo TB371FC entry (numeric ceiling
code-side `[UNKNOWN]`). Kill-switch surface in streamer.dll (mirror these names in v9 policy):
`disable_nvenc/qsv/amf_encoder`, `disable_dxva`, `disable_nvdec/amf/onevpl_decoder`,
`force_software_encoder/decoder` (+ detector `h264_requires_420_8bit`).

### §1.7 HDR / color transport `[OBSERVED]`

End-to-end chain in streamer.dll (detector: FFmpeg-table residue only, no live HDR pipeline):
DXGI advanced-color probe (`advancedColorSupported/Enabled`, `wideColorEnforced`, `IDXGIOutput6`)
→ HDR metadata struct (`red/green/blue/white_point` xy + `luminance_min/max` +
`max_full_frame_luminance` (MaxFALL-equivalent) + `bits_per_color`; local/remote variants)
→ scRGB→P010 compute shader (capture) / `render p010 to sdr` (tonemap-down) → H.264 SPS-VUI rewrite
(`color_space` primaries/transfer/matrix/range in-flight, `sps_vui_rewriter.cc`) → scRGB HDR swapchain
(`IDXGISwapChain3`, `SDR white level {}x scRGB`). HEVC mastering-display SEI *emission* and the on-wire
`hdr_meta` framing are `[UNKNOWN]` (parse-side evidenced, emit-side not literal; no Dolby Vision RPU encode).

### §1.8 Gaps vs YoYoRemote v8 (report-02 G1–G12, condensed)

| # | Gap | Severity | v9 action (→ §1.9) |
|---|---|---|---|
| G1 | v8 negotiates AV1-first (score 100) into SW `libsvtav1` or possibly-nonexistent HW AV1; UU has **no HW AV1 encode** | HIGH | AV1 HW only when probe submits a real frame; HEVC-HW > AV1-SW |
| G2 | v8 fabricates `avc1.640028` for H.264-444/10; UU gates `h264_requires_420_8bit` | HIGH | Hard-prune h264 to (420,8) unless exact-tuple probe passes |
| G3 | v8 decoder probe = `ffmpeg -h` availability only; UU decodes a frame per combo | HIGH | Decode-probe must submit AU + drain 1 frame |
| G4 | v8 `BATCH_DIAG,impl=…,kind=…` ≠ UU wire fields; encoder rows misread as decoder | MED | Emit UU-exact fields (+ additive `impl/kind`) |
| G5 | v8 stage taxonomy invented (`init/codec_query/create/submit/drain`) | LOW | Keep as superset; map `d3d11_init` faithfully |
| G6 | v8 lacks per-impl kill switches + GPU-regex denylist | MED | Import §1.6 policy surface as starter data |
| G7 | v8 models ffmpeg planar pix_fmts; UU truth is GPU surfaces NV12/P010/I444 | MED | Model `SurfaceFmt` distinct from pix_fmts |
| G8 | v8 `hdr` boolean only, no color metadata; UU carries full `hdr_meta` + VUI rewrite | HIGH | `ColorEncoding`+`HdrMeta` in offer/answer + config-change |
| G9 | v8 HW RC knobs absent (libx264-only presets) | HIGH | Per-vendor RC structs, probe-verified, B=0 |
| G10 | v8 "HW" encode drops the HW arg, CPU-pipes RGBA, fakes SPS/PPS+IDR | HIGH | Surface path (`hwupload`/native helper); CPU pipe last-resort |
| G11 | No capability cache (re-probe/3 s×24 combos) | MED | Cache keyed (LUID, driver, impl, tuple) |
| G12 | `forceSoftwareDecoder` is a flag only | LOW | `hardwareAcceleration` policy + SW canvas fallback + restart telemetry |

Keep from v8: joint (codec×chroma×depth×hdr) negotiation with rejection reasons; listed-but-failing
encoder ⇒ no candidate; `BATCH_DONE` discard-on-missing-terminator; tile-diff fallback rung.

### §1.9 Clean-room v9 blueprint: `v9-hw-encoder.ts` + `v9-webcodecs.js` (`PRESCRIBED`)

Principle: **probe submits real frames; negotiate only probed tuples; carry color explicitly;
zero B-frames on the latency path.** Additive protocol types (`HwImpl` incl. `vaapi`/`videotoolbox`/`mf`,
`SurfaceFmt`, `ColorEncoding`, `HdrMeta`, `HwCap`, `RcProfile`) ride `media.codec.offer/answer` +
per-stream config-change events — full shape in report 02 §4.1.

**Backend order (probe-gated, per adapter):** NVENC → QSV/oneVPL → AMF → **VAAPI (Linux, v9-new)** →
**VideoToolbox (macOS, v9-new)** → MF (Windows fallback) → software (OpenH264/libx264).
VAAPI/VideoToolbox/MF are absent-as-live-paths in UU's Windows build (§1.1) and must pass the same
real-frame probe before use. Prescribed per-vendor contracts (surface in, RC, GOP/B):

| Vendor | Surface in | Preset / RC (`PRESCRIBED`) | GOP / B |
|---|---|---|---|
| NVENC (≥8.0 gate) | NV12/P010/I444 registered D3D11 textures, else CUDA hwupload | P1 first (+1 only if budget allows); CBR, avg=max=target, VBV=1 s | `gop=fps` (clamp 30–120), `B=0`, IDR on PLI, scene-cut off |
| QSV/oneVPL (`libvpl` > `libmfxhw64`) | D3D11 shared surfaces; P8 staging fallback | `LowDelayBRC=on`, `MBBRC=on`, `LowPower=off`-first for HEVC, `CodingOption3` if supported; CBR | `gop=fps`, `B=0` |
| AMF | imported D3D11 NV12/P010 | speed preset, CBR, TARGET=PEAK, VBV=target, pre-clamp to caps | `HEVC_GOP_SIZE=fps`, `B=0` |
| VAAPI | DRM-PRIME NV12/P010 | CBR low-delay, RT-format probed | `gop=fps`, `B=0` |
| VideoToolbox | CVPixelBuffer NV12/P010 | `RealTime=true`, `AllowTemporalCompression=false` (≡B=0) | keyframe interval = fps |
| Software | I420 CPU | screenshare/ultrafast+zerolatency | `gop=fps`, `bf=0` |

**Probe (`CodecDetectorV9`):** spawn-isolated per `(impl, adapterLuid)`; UU-exact `BATCH_DIAG` +
`BATCH_DONE` (discard without terminator); encoder = init+submit+drain (`bytesOut>0`, force-IDR recheck),
decoder = init+decode+drain (fixes G3). Default matrix pruned pre-submission: h264⇒(420,8) unless proven,
AV1⇒420 only, (444,*)⇒HEVC only. Cache `*_codec_capability_cache.json`. Policy import = §1.6 kill
switches + GPU-regex denylist.

**WebCodecs sweep (`v9-webcodecs.js`):** build codec strings from actual SPS/PPS/VPS (never fabricate
H.264-444/10 strings, G2); gate every candidate and every `colorSpace {primaries,transfer,matrix,fullRange}`
with `VideoDecoder.isConfigSupported` / `VideoEncoder.isConfigSupported`
(`hardwareAcceleration:"prefer-hardware"`); `optimizeForLatency:true`; Annex-B→length-prefixed conversion;
config-change → reconfigure + throttled PLI; queue depth ≤2. **HDR:** PQ/BT.2020 must be tonemapped
(canvas2d or WebGL scRGB→sRGB + 2020→709, SDR-white-scaled) or renegotiated to host-side
P010→SDR with `hdr:false` — never present PQ to a plain `<video>` and call it HDR.

**Acceptance gates:** every negotiated tuple has a cached `result=ok` row; `max_num_reorder=0` in emitted
SPS; IDR ≤1 frame after PLI; SetRate reconverges ≤2 frames; HDR ΔE within harness tolerance; kill-switch
fallback without session restart; missing `BATCH_DONE` ⇒ caps discarded.

---

## §2 Real WebRTC P2P, STUN/TURN & `<50ms` Hot-Failover Blueprint

*Source: [report 01](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/01-quic-webrtc-p2p.md).*
*Gap IDs here are `§2-G*` (report-01 numbering), disjoint from §4's.*

### §2.1 Division of labor: thin shell, fat streamer `[OBSERVED]`

```mermaid
flowchart LR
  subgraph GV["GameViewer.exe (Qt shell, 79.7 MB)"]
    UI["UI / device list / relay toggle"]
    SIG["Signaling: libcurl 8.2.1 + OpenSSL 1.1.1m<br/>signal_server_url_list, SNI list"]
  end
  subgraph SD["streamer.dll (monolith, 20.5 MB)"]
    EX["ExchangeControllerInterface<br/>ExchangeControlledInterface"]
    ICE["ICE: UDPPort/STUN + TurnPort<br/>+ TCP + Enhanced Hole Punching"]
    RTP["RTP/SRTP media, DTLS, GoogCC"]
    DC["DataChannel x5<br/>binary/file/streamer/text/control"]
    DTRAP["DcTransportWrapper:<br/>SCTP | QUIC (ngtcp2) | KCP+RS-FEC"]
    NP["NetworkProbeLoop<br/>/api/v1/echo_server, UDP ping"]
    FM["Failover: manual + auto switch,<br/>ICE restart, flap guard"]
  end
  UI --> EX
  SIG --> EX
  EX --> ICE
  EX --> RTP
  EX --> DC
  DC --> DTRAP
  ICE --> NP
  NP --> FM
  FM --> ICE
```

GameViewer imports exactly one streamer symbol and exports nothing (E4/E6). Its relay strings are
UI/policy only (`relay_mode_update`, `relay_change result=blocked reason=entitlement`,
`use_relay`, `current_is_relay_`) — the *decision to allow* relay lives in the shell, the *mechanism*
in streamer `[INFERRED]`. Streamer's 113 exports are not a transport API (2 Exchange getters + GPU-pref
data + 109 Intel `ctl*`); §2.2–§2.5 are internal, reached through the two interface exchanges.

### §2.2 ICE / STUN / TURN (stock cricket allocation, server-supplied servers) `[OBSERVED]`

Forked libwebrtc is statically linked (689 unique `webrtc`/`peerconnection` strings,
`..\..\p2p\base\…` / `..\..\pc\…` paths; ngtcp2 1.10.0 + OpenSSL 1.1.1w+quic fork). The `cricket`
allocator is near-verbatim (`basic_port_allocator.cc`, `stun_port.cc`, `turn_port.cc`, `tcp_port.cc`):
UDP ports handle STUN candidate generation; TCP ports; TURN ports via
`CreateTurnPort(RelayServerConfig)` with `turn_port_prune_policy` (excess allocations pruned);
`WebRTC-UseTurnServerAsStunServer` field trial; `skip_relay_to_non_relay_connections` policy.
**No `stun:`/`turn:` host is hardcoded in either binary** — per-session `iceServers` (+ `gzip_sdp`,
`ice_id`, `force_relay`, `relay_ins_type`, `publisher/subscriber_relay_isp`, `is_lan_connection`)
arrive in signaling app-data, presumably geo/ISP-selected `[INFERRED]`. Fleet topology, credential
issuance, and allocation lifetime are server-side `[UNKNOWN]`.

**Enhanced Hole Punching** (custom, not upstream): dedicated punch thread + UDP sockets injected into
the allocator as extra ports; both peers' NAT types classified (cone vs linear/random symmetric —
binary spelling `Symmeric` preserved in report 01) with an 8-entry punch matrix
(`ConePunchToLinearSymmeric`, `BothRandomSymmericPunch`, …); symmetric peers handled by **port
prediction** — exactly the case vanilla ICE fails `[INFERRED]`. Magic response value `[UNKNOWN]`
(identifier + comparison site only). Guards: skip when already-P2P/writable, firewall abort
(`found firewall, stop punch`), ICE-restart resets the punch thread.

### §2.3 DataChannel transports: SCTP vs QUIC vs KCP-mix `[OBSERVED]`

Three interchangeable transports under `DcTransportWrapper`, negotiated per session/mid in SDP via
custom attributes **`a=x-uuremote-quic`** and **`a=x-uuremote-mix-kcp`** (adjacent to
`sctp-port`/`max-message-size`; exact value encoding `[UNKNOWN]`):

1. **SCTP** — `DcSctpTransport` over ICE (dcsctp, stock ordered/unordered semantics).
2. **QUIC** — `QuicDataChannel` over `QuicConnectionInternal(IceTransportInternal, RTCCertificate,
   SSLRole)` (WebRTC DTLS cert as TLS credential); **one QUIC stream per DataChannel `sid`**;
   ngtcp2 1.10.0 + `ngtcp2_crypto_quictls_*` over OpenSSL 1.1.1w+quic. Gates: `quic_enabled=` /
   `test_quic_enable1/2=` + SDP attribute; setup gated on DTLS-active (`Skipping QUIC negotiation:
   DTLS not active for mid=`). **This resolves v8's "whether QUIC carries media": QUIC carries
   DataChannel streams; media remains RTP/SRTP** `[INFERRED from quoted literals]`. 0-RTT/migration/
   DATAGRAM use `[UNKNOWN]` (linked, no UU-level usage strings).
3. **KCP-mix** — `DcKcpTransport` (KCP ARQ + Reed-Solomon FEC side-stream, `DcKcpFecGenerator/Receiver`,
   `ikcp_*` symbols), loss-ratio-tuned; gates `mix_kcp=`/`enable_mix_kcp=` + SDP attribute + Windows
   AVX2/BMI2 CPU gate. Wire format/MSS/FEC sizing `[UNKNOWN]`.

Five logical channels ride whichever transport wins: `binary`, `file`, `streamer`, `text`, `control`
(per-channel transport assignment `[UNKNOWN]` — selection strings are per-mid). Media context:
DTLS fingerprint + SRTP profiles + GoogCC (`bwe_loss_overuse_time_ms`, …) unchanged from v8 §03.

### §2.4 Signaling, echo servers, probing `[OBSERVED]`

Managed multi-URL signaling list with per-server SNI/TLS-verify-host handling
(`signal_server_url_list`, `sni_required_signal_server`, `[session:{}] signal server[{}] url:{}…`).
`NetworkProbeLoop` fetches `/api/v1/echo_server` (TTL via `get_echo_server_ttl`), sends paced UDP
pings per physical route (`send_ping begin… pacing={}/{}ms`, partial-data-on-timeout), and pushes
network state upstream — the measurement substrate for relay choice and auto-switch `[INFERRED]`
(cadence values `[UNKNOWN]`). Gzipped SDP (`gzip_sdp`) + restart offers + `dual negotiate`
(semantics `[UNKNOWN]`).

### §2.5 Failover: instrumented ICE-restart state machine `[OBSERVED]`

```mermaid
stateDiagram-v2
  [*] --> Gathering: iceServers from signaling
  Gathering --> Punching: srflx complete, need_to_p2p_punch
  Punching --> P2P: writable pair
  Gathering --> RelayUDP: relay nominated
  Punching --> RelayUDP: punch fail / firewall stop
  P2P --> RelayTLS: auto-switch, loss too high (force)
  P2P --> RelayUDP: auto-switch, prefer udp
  RelayUDP --> RelayTLS: auto-switch, loss too high
  P2P --> Restart: manual switch / ICE restart
  RelayUDP --> Restart: manual switch
  RelayTLS --> Restart: manual switch
  Restart --> Gathering: ice_transport_type changed, punch_thread reset
  Gathering --> P2P
  Gathering --> RelayUDP
```

- **Manual:** `switch_network_notify` → `attempt_switch_relay_type` → ICE restart with new
  `ice_transport_type`; counters (`attempted_manual_switch_cnt`, `success_switched_cnt`), latch
  (`has_success_manual_switched_relay`), pre-switch snapshots. Shell gates entitlement (§2.1).
- **Auto:** network monitor (`filter_network_monitor loss rate is too high, try to switch to tls
  relay` / `…switch to relay, prefer udp`); two-level triggers — `possible_auto_switch_*` (mild) and
  `force_auto_switch_pkt_loss/latency` (hard) `[INFERRED shape]`; flap guard `Too many success switch!!`.
  Numeric thresholds are runtime/config `[UNKNOWN]`.
- **Mechanics:** switch = ICE restart + re-punch. **No make-before-break standby evidence in streamer**
  (absence-of-strings provisional negative `[INFERRED]`). UU's gap is thus bounded by re-negotiation +
  re-punch (100s of ms–seconds), not a mux flip. Relay choice inputs (`relay_ins_type`, ISP/geo, NAT
  types, LAN flag) are server-decided and pushed down.

### §2.6 Gaps vs YoYoRemote v8 (report-01 G1–G10)

| # | Gap | UU 4.50 | YoYoRemote v8 `[OBSERVED]` |
|---|---|---|---|
| G1 | Own STUN | Managed fleet, per-session (§2.2) | Hardcoded Google STUN (`rtc.js:9-13`); no YoYo STUN server |
| G2 | TURN + ephemeral creds | `TurnPort(RelayServerConfig)`, prune policy, `turns:` parser, TLS-relay class | **No TURN at all**; symmetric-NAT peers silently stay on WS relay |
| G3 | NAT depth | Hole punching + classification + port prediction (§2.2) | Browser-default ICE only |
| G4 | DC structure | 5 channels over selectable transports | Single **ordered** `media` channel (`rtc.js:91`) — head-of-line blocking |
| G5 | DC agility | QUIC-stream + KCP/RS-FEC transports (§2.3) | SCTP only on controller DC |
| G6 | Failover trigger | Loss/latency monitor, two-level, counters, flap guard | Badge flip on `connectionState`; no `getStats()`, no restart (§4-G6 converges) |
| G7 | Hot standby | (UU also lacks make-before-break) | Neither has it; v9 `<50ms` requires it (§2.7) |
| G8 | Relay probing | `NetworkProbeLoop` UDP measurement + TTL'd echo list | `RelayPool` is **dead code**: single node, `recordProbe()` has zero callers, RTT stays 0 (§2.7 fixes the feed) |
| G9 | Switch semantics | Transport actually switches (restart + counters) | `relay.switch` only relabels `roomRelayNode` + audit log |
| G10 | ICE config | Per-session `iceServers` + gzipped SDP | Static `RTC_CONFIG`; no server-driven rotation |

Keep from v8: `RelayPool` scoring core (EWMA α=0.3, load, circuit breaker) as a *selection* function and
the `relay.switch`/`relay.nodes` protocol surface — the missing pieces are measurement feed and actuation.

### §2.7 Clean-room v9 blueprint (`PRESCRIBED`; own names/values, RFC-based)

No UU wire formats are copied (punch magic, KCP format, `x-uuremote-*` values, `relay_ins_type`
enum are `[UNKNOWN]` anyway). v9 uses `yoyo-*` names and standard mechanisms.

**1. Built-in RFC 5389 STUN — `packages/server/src/v9-stun.ts`.** UDP+TCP :3478, Binding-only
(XOR-MAPPED/MAPPED, SOFTWARE="YoYoRemote", FINGERPRINT), per-IP token-bucket rate limit,
request-size-capped responses (no amplification), zero deps (`node:dgram` + manual codec, cookie
`0x2112A442`); RFC 5389 §15 vectors + browser srflx interop tests. Same socket answers pool probes.

**2. TURN, HMAC ephemeral credentials — `packages/server/src/v9-turn.ts`.** RFC 8656 long-term creds,
coturn-style in-process (sidecar with same secret allowed):
`username="<exp>:<userId>:<roomHash>"`, `credential=base64(HMAC-SHA1(secret, username))`, TTL 3600 s
(max 86400), secret rotation with grace; constant-time verify, stateless nonce (600 s), Allocate/
Refresh/CreatePermission/ChannelBind, 5-tuple table (600 s idle), per-user quotas. UDP at minimum;
TCP/TLS (`turns:`) for blocked-UDP — v9's analogue of UU's TLS-relay class, reached via standby PC,
not ICE restart. Errors per RFC 8656 (401/403/486/508 → pool degrade). Browser fetches
`GET /api/v1/ice-config` (authenticated, room-scoped, `no-store`) — deletes the Google-STUN default (G1/G2/G10).

**3. Dual-DataChannel P2P — `apps/controller/v9-webrtc.js`.** One PC, trickle ICE, `restartIce()` exposed:
`yoyo.control` (ordered/reliable — input, clipboard, control JSON) + `yoyo.media` (unordered,
`maxRetransmits:0`, droppable binary — kills G4 head-of-line blocking); optional `yoyo.file` only if
measured interference persists. `iceTransportPolicy:'all'`, `max-bundle`, 500 ms `getStats()` sampler
(RTT/loss/jitter/candidateType/relayProtocol) deliberately parallel to UU telemetry *shape*.
QUIC/KCP DCs are unavailable to web controllers (no standardized JS API) — SCTP + unordered streams +
app-level FEC/resume carry the loss-tolerance role; WebTransport is a future optional transport behind
the same interface, not a v9 requirement.

**4. `<50ms` make-before-break hot failover** (the design UU does not have — §2.5):

```mermaid
flowchart TD
  A["TransportManager (v9-webrtc.js)"] --> P["Primary PC: P2P host/srflx"]
  A --> S["Standby PC: TURN relay, pre-connected"]
  A --> W["WS relay (existing hub socket)"]
  P --> MUX["Frame/control mux (per-plane seq)"]
  S --> MUX
  W --> MUX
  MON["20ms heartbeat both transports<br/>+ 500ms getStats"] --> DEC{"degraded?"}
  DEC -->|"possible: mild x N samples"| PREP["pre-warm standby,<br/>sync seq state"]
  DEC -->|"force: heartbeat miss / hard loss"| FLIP["flip mux (target <=5ms)"]
  PREP --> DEC
  FLIP --> LOG["counters + flap guard"]
  LOG --> RECOV["background restartIce()<br/>switch back after 10s stable"]
```

- Standby PC (`iceTransportPolicy:'relay'`, TURN only) established + heartbeat-verified at session
  start (one TURN allocation/session, quota-accounted); WS relay is standby-of-last-resort.
  During *possible* state the agent dual-sends media frames to both PCs (no keyframe request on flip).
- Budget: **detect ≤25 ms** (20 ms heartbeat + sample; force = 1 missed heartbeat + RTT spike, or
  loss >15% ×2 samples, or `disconnected` — never wait for ICE `failed`) + **decide ≤5 ms** +
  **flip ≤5 ms** (pointer swap; in-flight dead-transport messages dropped, control deduped by
  idempotency keys/seq) + **first standby frame ≤15 ms** = **<50 ms control-plane gap (p95)**.
- Slow path mirrors UU: background `restartIce()`/re-probe, switch-back only after 10 s stable,
  flap guard max 3 switches/60 s then latch + badge. Agent mux dedupes by media seq; signaling
  additions `rtc.standby.*`, `transport.switch/switched` (v9-original names). Telemetry counters
  parallel UU shape (`attempted/success_*_switch*`, `pre_switch_loss_rate`, `network_switched_type∈{p2p,turn-udp,turn-tls,ws}`).
  Acceptance: kill-primary harness (§4.2 P2P-kill), p95 <50 ms, zero dup/lost control (seq-checked).

**5. Probe-driven selection (revives dead pool, G8):** `GET /api/v1/echo_server` extended with
TTL'd `{server_list:[{id,region,urls,priority}], ttl_s}`; relay nodes self-probe STUN every 5 s and
controllers report standby heartbeat RTT — both finally feed `RelayPool.recordProbe()`. Pool chooses
standby candidates at setup; the mux flip itself never waits on the pool. Multi-node `relay.switch`
becomes real (agent re-attaches WS-relay sender; TURN paths are ICE-addressed); single-node today = no-op.

**Security invariants:** HMAC creds room-scoped + nonce replay protection + quotas; STUN
rate-limited/anti-amplification; no third-party STUN in prod (Google = explicit dev flag, off by
default); DTLS-SRTP browser-native, E2EE keys unchanged across flip (standby DTLS completed before
carrying traffic); failover never silently downgrades (`p2p→ws` badges + logs; TURN keeps SRTP).

**Build order:** STUN+vectors → TURN+`ice-config` (delete Google default) → dual-channel PC →
standby+mux+kill harness → probe feed + slow-path/flap guard.

---

## §3 Cross-Platform Native Tray, Installers & OS Bridges Blueprint

*Sources: [report 04](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/04-native-tray-installer.md) (tray/installer/service),
[report 05](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/05-os-driver-abstraction.md) (drivers/OS abstraction),
[report 03](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/03-apk-dex-architecture.md) (Android session, §3.7).*

### §3.1 NSIS install (`$PLUGINSDIR`) `[OBSERVED]` plugins, `[INFERRED]` script flow

```
NSIS outer setup (modern-wizard.bmp UI)
 ├─ System.dll        stock: Alloc/Call/Get/Store…
 ├─ nsDialogs.dll     stock: custom pages
 ├─ LogEx.dll         stock: installer logging
 ├─ nsProcess.dll     _FindProcess/_KillProcess/_CloseProcess → stop old GameViewer* pre-overwrite
 ├─ AccessControl.dll Grant/Deny/SetOn{File,RegKey} → ACLs for Users
 ├─ ShellExecAsUser.dll ShellExecAsUser → launch in interactive session from elevated installer
 ├─ SimpleSC.dll      Delphi SCM wrapper → register GameViewerService (§3.2)
 └─ UURemoteHelper.dll vendor: SetShortcutAumid / GetShortcutTarget / RegexMatch (§3.2)
        ▼ files → $_38_ payload (GameViewer{,Server,Service,Launcher,Healthd}.exe,
           cleanup_utils.exe, Uninstall.exe, drivers/, html/…)
```

The NSIS *script text* was not among assigned targets — branch conditions, exact service params,
firewall steps, survey flow remain `[UNKNOWN]` (§5.2). Hardening debt `[OBSERVED]`: SimpleSC
ASLR+NX **off** + no Authenticode; UURemoteHelper no Authenticode; payload EXEs modern
(ASLR+NX+CFG+Authenticode). v9 meets the payload bar, never the plugin bar (§3.4).

### §3.2 Service, launcher, tray, uninstall `[OBSERVED]` (correction: tray ≠ service/launcher)

- **SCM service:** SimpleSC (34 exports: install/remove/start/stop/restart, logon-account +
  `SeServiceLogonRight`, failure actions, delayed-auto-start) installs `GameViewerService.exe`,
  which dispatches via `StartServiceCtrlDispatcherW`/`RegisterServiceCtrlHandlerExW`, watches WTS
  sessions, and spawns the user-session payload with `CreateProcessAsUserW` on the input desktop
  (`DuplicateTokenEx` + `OpenInputDesktop`). Exact start type/failure delays = script-only `[UNKNOWN]`.
- **Launcher:** owns `HKLM\…\CurrentVersion\Run` → `"GameViewer.exe" --auto-run`; handles
  `--launcher-action=create-desktop-shortcut` (+ `.lnk`); upgrade hygiene (version-dir/log pruning,
  non-fatal `continue_startup`); `Global\GAMEVIEWER-IPC-SERVER-…` named objects coordinate processes.
- **Vendor helper:** `UURemoteHelper.SetShortcutAumid` stamps AppUserModelID via property store
  (taskbar grouping); `GetShortcutTarget` repairs stale shortcuts; `RegexMatch` for version/path cleanup `[INFERRED]`.
- **Tray (in `GameViewer.exe` only):** Qt `QSystemTrayIcon` over `Shell_NotifyIconW` (`ev_b499c615…`);
  5 menu actions — `tray_show_main_window`, `tray_safe_lock` (PIN lock gating sensitive actions),
  `tray_help_feedback`, `tray_check_update`, `tray_exit` (+ separators, SVG icons); close-to-tray
  setting (`Minimize to Tray`); unknown action ids logged+ignored; creation failure non-fatal `[INFERRED]`.
  Localized captions/tooltip/balloons `[UNKNOWN]` (Qt resources not extracted).
- **Uninstall:** stock NSIS stub + `cleanup_utils.exe` deep cleanup (`--check-nevaudio`,
  `--skip-uninstall-survey`, `logoutForUninstall*`, driver `ForceRemove/NoRemove`, per-user hive via
  `LoadUserProfileW`). No `netsh`/INetFw strings in any assigned binary → firewall handling `[UNKNOWN]`
  (likely none created; outbound-only model `[INFERRED]`).

### §3.3 Gaps vs YoYoRemote v8 (report-04 G1–G8)

v8 today: `packages/{agent,cli,protocol,server}` — **no `packages/desktop`**, headless CLI agent,
no tray/service/installers (`systemd`/`launchd` appear only as protected-process names).

| # | UU has | v8 | Severity |
|---|---|---|---|
| G1 | Tray + 5-item menu + minimize-to-tray | No desktop/tray code | **Critical** |
| G2 | SCM auto-start, failure actions, logon privileges | No service/daemon install | **Critical** |
| G3 | `Run --auto-run` + AUMID `.lnk` | None | High |
| G4 | Session-0 → user-session spawning (WTS) | Runs in invoking shell only | High |
| G5 | One-click NSIS + deep-clean uninstall | Delete-files only | High |
| G6 | Payload hardening bar | N/A (no native payload) | Medium |
| G7 | Launcher upgrade pruning | Updater without version-dir isolation | Medium |
| G8 | Safe-Lock local gating | No equivalent | Medium (v9 opportunity) |

### §3.4 Clean-room v9 blueprint: `packages/desktop` + installers (`PRESCRIBED`)

Rule: reproduce the lifecycle *shape*, never UU binaries/names/keys/GUIDs. Zero-native-addon Node
agent + tiny native tray helper + OS-native service registration via CLI tools.

**`packages/desktop` (`yoyo-tray`, `@yoyoremote/desktop`):**

```
src/tray.ts (cross-platform controller) · tray-windows.ts · tray-linux.ts · tray-macos.ts
menu.ts · agent-supervisor.ts (spawn/restart agent, health) · safe-lock.ts (v9.1)
native/win32-tray helper (Shell_NotifyIconW, no Qt) · native/macos-tray.swift (NSStatusItem) · assets/icon-16..256.png
```

Mechanisms use public OS APIs independently implemented: Windows `Shell_NotifyIconW`+popup menu;
Linux StatusNotifierItem over D-Bus (AppIndicator fallback); macOS `NSStatusItem` — tiny helper
binaries driven over stdio JSON (preferred over N-API addons). Menu = clean-room equivalent of the
recovered 5 (`show_main_window`, `lock` (v9.1), `check_update`, `help_feedback`, `exit`) + dynamic
agent-status / `start_at_login` toggle / `open_logs`. Behaviours: close-to-tray setting, unknown-id
log+ignore, tray-failure non-fatal, `--auto-run` accepted, single-instance mutex (`Global\YoYoRemoteTray`,
new name), AUMID `com.yoyoremote.tray` on process + shortcuts.

**Installers (`scripts/install-windows.ps1` + `yoyoremote-v9.nsi`, `scripts/install-linux.sh`,
`scripts/install-macos.sh`):**

- *Windows (SCM):* `sc.exe create YoYoRemoteAgent start= auto|delayed-auto`,
  `sc.exe failure … restart/60000`, description/logon via `sc.exe config`; `icacls` ACLs (replaces
  AccessControl); post-install launch unelevated; desktop/Start-menu `.lnk` (AUMID) + opt-in `Run`
  key `--auto-run`; uninstall = `sc stop/delete` → `yoyo-cleanup` (own logout/Run/shortcut/ACL removal,
  `--skip-survey` parity) → delete `HKLM\SOFTWARE\YoYoRemote\*`. Optional owned `yoyo-service.exe`
  (small SCM host spawning the Node agent in the user session via public WTS/`CreateProcessAsUserW`).
  Stock NSIS plugins only — do not bundle SimpleSC/AccessControl/ShellExecAsUser. All PEs
  ASLR+NX+CFG(/GS) + Authenticode (payload bar).
- *Linux (systemd):* system `yoyoremote-agent.service` (`Restart=on-failure`, multi-user target) +
  user `yoyoremote-tray.service` (`default.target`), `daemon-reload && enable --now`; desktop entry +
  hicolor icons; autostart `.desktop` fallback; uninstall `disable --now` + `--purge` data wipe.
- *macOS (launchd):* `com.yoyoremote.agent.plist` (`RunAtLoad`, `KeepAlive{SuccessfulExit=false}`,
  `ThrottleInterval=5`, logs under `~/Library/Logs/YoYoRemote/`), tray auto-start via `SMAppService`
  (or same LaunchAgent `--auto-run`); TCC preflight printed at install (coordinate §3.6); uninstall
  `launchctl bootout`. App bundle/notarization = v9.1.

Owned names (all distinct from UU targets): service `YoYoRemoteAgent`, keys
`HKLM\SOFTWARE\YoYoRemote\Agent`, units `yoyoremote-{agent,tray}.service`, label `com.yoyoremote.agent`.
Acceptance: fresh-install→reboot persistence without manual launch; full tray menu incl. quit/close-to-tray;
idempotent upgrade (no dup Run keys/units, repaired shortcuts); clean uninstall (data only with `--purge`);
locked-session hosting verified (Windows); REA hardening clean on shipped helpers.

### §3.5 Driver capability classes (report 05) → what YoYo needs

`[OBSERVED]` UU stack (capability *classes* only — no IOCTL/ordinal copying): UMDF 2.25 IddCx virtual
display (`GameViewerIddDriver`, DXGI/D3D11/MMCSS, Win11 section separate); KMDF PortCls virtual audio
pair (`nevaudio.sys`: `NeWaveSpeaker`/`NeTopologySpeaker` render + `NeWaveMicArray`/`NeTopologyMicArray`
capture, MDL pin path, `BCryptVerifySignature` SDK gate; `Nevaudiosdk.dll` ordinal-only exports over
`DeviceIoControl`); KMDF VHF raw-PDO input (`uuycinput.sys`, `LowerFilters=vhf`, NKRO→6KRO flattening,
handle attribution) + mouse upper-filter (`uuycinputmf.sys`, `VID_5E2A/PID_71B4`); bundled third-party
ViGEmBus (BSD-3 Nefarius, **SYSTEM_START** — never bundle/redistribute); `DriverHelper.exe` elevated
lifecycle (`<uuycinput|gvinput|nevaudio> <report|ready|ready-existing|probe|remove>`: inventory→assess→
plan→act→converge, SHA-256 deployed-vs-source, mutation lock, elevation gate, F24 probe round-trip).

Cross-platform equivalents (v9 zero-native-addon stance — Node spawns CLI helpers/ffmpeg/PowerShell;
**no `.node` addons, no shipped kernel drivers in v9.0**):

| Capability | Linux | Windows | macOS |
|---|---|---|---|
| Capture | X11 `x11grab` ● / Wayland PipeWire-portal ◐ | DXGI helper (next), `gdigrab` now ● | ScreenCaptureKit helper ◐, `avfoundation` now ● |
| System audio | Pulse monitor ● | WASAPI loopback helper (v9.1; now: honest unsupported) | ScreenCaptureKit `capturesAudio` ● |
| Virtual mic/display/input devices | PipeWire null-sink ● / `xrandr VIRTUAL*` ● / `uinput` ● | own drivers = v9.2+ program ○ | private/virtual = v9.2+/unsupported ○ |
| Input inject | `xdotool` (X11) / `uinput` (Wayland) | `SendInput` (UIPI-limited) | `CGEvent` (Accessibility TCC) |

### §3.6 Clean-room bridges + preflight (`PRESCRIBED`, report 05 §3–§4)

Keep the existing pure-spec-builder + injectable-runner + dryRun pattern (`platform-os.ts`). All spawns
argv-arrays, `shell:false`.

- **`v9-native-capture.ts`** — `NativeCaptureAdapter implements CaptureAdapter` (contract unchanged).
  Selection (first *preflight-ready* wins): Linux PipeWire→X11→synthetic; Windows DXGI-helper→gdigrab→
  synthetic; macOS ScreenCaptureKit→avfoundation→synthetic. `YOYO_CAPTURE` overrides. Helper backends
  emit YoYo's own 16-byte frame header (`{w,h,stride,pts100ns}`) — do not mirror IddCx internals.
  Backpressure = drop-oldest-complete-frame; synthetic remains universal/CI fallback.
- **`v9-native-io-bridge.ts`** — `NativeIoBridge implements InputAdapter`; `viewOnly` gate **first**,
  then xdotool/uinput/SendInput(no `shell:true`; PowerShell pattern)/CGEvent by platform
  (`YOYO_INPUT` overrides). Required fixes vs current `input.ts`: emit `keyup` on `key.up`; release
  held keys/buttons on `setViewOnly(true)`; wheel = `⌊|Δ|/120⌋` clicks; touch/gamepad return
  `false` (unsupported) instead of moving the mouse. Lock/mute/monitor delegate to `platform-os.ts`.
- **`tcc-permissions.ts`** — pure `preflightOsPermissions(env, run?) → OsPermissionReport` (injectable
  for tests; read-only probes <250 ms; macOS uses preflight-only APIs, never triggers prompts).
  Checks: linux session/x11grab/wayland-gst/uinput-group/xdotool/pulse/xrandr; win console-session/
  elevation/gdigrab/WASAPI-helper/Idd; mac TCC screen/accessibility/microphone/input-monitoring/session.
  Unknown blocks the real backend but not synthetic fallback; startup log line explains *why* synthetic
  engaged (the `DriverHelper report` lesson, without drivers). Unit tests with fake env/run per platform.
- **Phasing:** v9.0 = preflight + ffmpeg/helper-less bridges + uinput helper script, EDID (xrandr)
  unchanged, Windows system-audio honestly unsupported. v9.1 = signed DXGI/WASAPI/ScreenCaptureKit
  helpers. v9.2+ (separate signed-driver program) = own IddDriver/VHF-class input/virtual-audio with
  EV+HLK and a DriverHelper-style assess/probe/remove lifecycle — never UU/NetEase/Nefarius binaries,
  HW IDs, IOCTLs, or SDK ordinals. EDID generation (`v8-audio-edid-hw.ts`) stays pure-TS; backends
  `synthetic|xrandr|iddriver|cgvirtual` (last two capability-gated stubs until signed drivers ship).

### §3.7 Android session blueprint distilled from DEX/JNI (report 03)

`[OBSERVED]` split: **`libstreamer.so` = 24-export core** (`JNI_OnLoad/Unload`, 2 `Exchange*Interface`
getters, 15 `streamer::device::*` view/audio callbacks, 5 WebRTC `NetworkMonitor` natives; PeerConnection/
ICE/codecs hidden) ← **`libstreamer-jni.so` = 53 `Java_*`** (controller 21, controlled 18, view/capture 10,
WebRTC-audio 5) + 76 C++ symbols incl. both callback namespaces (`InitGlobalJni`, `(handle, data, len)` tuples).
`libinputmanager{,_jni}.so` = label↔code translation only (4 natives); `libnrdsign.so` = opaque `httpSign`.

DEX (17,792 classes, JADX-free): `AndroidStreamerController` (21 natives, sole `byte[]→ByteBuffer`
adaptation) vs `AndroidStreamerControlled` (18 natives, `[B` sends, sole `SendSignalData`); base classes add
18 `On*` reverse callbacks → typed `Delegate` enums/objects at the boundary; service facade
`IPluginStreamer`/`IControllerService` (16) / `IControlledService` (12) — with render start/stop leaking
*off*-interface on impls `[OBSERVED]`. Field-exact models: `StreamerRoomConfig` (signalServers,
sniRequiredServers, token, appData, streamerConfig, report*…), `VideoCaptureConfig` (codecType,
chromaSampling, hdr, fps, frameQuality, …), `IceNetworkConfig{type ∈ ALL,RELAY}`, `StreamStatsInfo`
(30 fields incl. `encoderImpl/decoderImpl`, per-stage intervals, `jank`, `abnormalAnalyze`),
`StreamerChromaSampling{K420,K422,K444,K400}`. **Negatives:** no `MouseMode` enum (ability-gated
strings — v8's 4-mode machine stands), no `Tv*Activity` class_def + no `tablet` strings (TV UI presumed
in encrypted `assets/39285EFA.dex` via `lib39285EFA.so` `[INFERRED]`; `LEANBACK_LAUNCHER` binding `[UNKNOWN]`),
no Java `PeerConnection` (ICE fully native), no gamepad class/JNI (axes likely ride `SendControlData` `[INFERRED]`).

v9 prescription: mirror the asymmetry in `v9-types.ts` (signal host-owned; controller
`login/connect/switchIceNetwork`, controlled `create/checkAlive/sendSignalData`; JSON capability strings
gating H.265/AV1/444 + ported `disable_h265`/`force_software_decoder` workaround lists); `switchIceNetwork`
via `setConfiguration({iceTransportPolicy})` + renegotiation; HUD from UU's stats field set via `getStats()`;
touch/VK widget checklist from recovered classes (`PointerMouseView`, `GestureContainer`, VK view families,
10-endpoint keymapping cloud sync); TV = 10-foot leanback-style PWA keyed on `isTvUIMode`-equivalent
detection (**not** a claimed `TvMainActivity` port); render = WebCodecs `VideoFrame` preserving
6-float `setTransform` crop/rotate semantics.

---

## §4 Glass-to-Glass SLA (`≤16ms LAN / ≤35ms WAN`) & 5-Profile Weak-Network Scorecard

*Source: [report 06](file:///data/seoul/projects/yoyoremote/.re/evidence/v9/06-v9-competitive-sla.md).*
*Gap IDs here are `§4-G*` (report-06 numbering), disjoint from §2's. All YoYo numbers are targets.*

### §4.1 Definitions (measurement contract)

- **Pipeline latency (primary gate):** `t_lastPixelRendered(N) − t_grabStart(N)` = Capture + HW Encode +
  Packetize/FEC + Net (one-way) + De-jitter + WebCodecs Decode + Render (+E2EE) + reserve.
- **Event-to-photon (secondary, mandatory report):** host change → photons; adds capture quantization
  (avg period/2) + vsync. At 60 Hz it **cannot** average ≤16 ms, so the LAN gate is tier-conditioned:
  **Esports 144 Hz** (event-photon p95 ≤22 ms), **Mainstream 60 fps** (≤26 ms), Saver = report-only.
  Pipeline p95 ≤16 ms applies at both 144/60 tiers. Quoting pipeline-only as "glass-to-glass" without tier is a spec violation.
- Clocks: loopback <0.1 ms; split-host NTP + RTT/2, error bound reported, gate valid only if bound ≤2 ms.
  Stats: p50/p95/p99 over ≥1,800 frames after ≥5 s warmup, median of 3 runs; single run never passes.

### §4.2 Stage budgets (1080p, H.265 HW, E2EE on) — LAN ≤16 ms / WAN ≤35 ms (p95)

| Stage | LAN p95 | WAN p95 |
|---|---|---|
| Capture (+convert) | 2.0 ms | 2.0 ms |
| HW encode (+submit/drain) | 4.0 ms | 4.0 ms |
| Packetize/FEC share + RTX store | 0.5 ms | 0.5 ms |
| Network one-way (unordered DC) | 1.5 ms | 13.0 ms |
| De-jitter (latest-wins) | 0.5 ms | 4.0 ms |
| WebCodecs HW decode | 3.0 ms | 3.0 ms |
| Render | 2.0 ms | 2.0 ms |
| E2EE wrap/unwrap | 0.5 ms | 0.5 ms |
| Reserve (+RTX-wait WAN) | 2.0 ms | 6.0 ms |
| **Total (p50 gate)** | **16.0 ms (p50 ≤9)** | **35.0 ms (p50 ≤22)** |

WAN reference = metro fiber RTT ≤26 ms; gate scales as `22 ms local + oneWayNet-p95`
(intercontinental RTT-150 ⇒ ≈97 ms — unqualified "≤35 ms WAN" claims are non-compliant).
Per-codec sub-budgets (p95): H.265/H.264 HW enc ≤4/dec ≤3 ms; AV1 HW enc ≤6/dec ≤5 ms (probe-pass only,
SW AV1 excluded); tile-diff enc+dec <5 ms (continuity, excluded from headline); SW fallback report-only.
UX gates: mouse-echo LAN ≤20/WAN ≤40 ms; keypress ≤22/≤42; cursor-shape ≤4 ms after arrival (bypass
de-jitter); pacing jitter p95 ≤1 ms @144 Hz / ≤2 @60 Hz; join→first frame ≤1.0 s P2P / ≤1.5 s TURN (LAN).

**Why current tree fails by construction (`§4-G*` baseline):** G1 agent sends WS-only (no agent
`RTCPeerConnection`, relay-stub answer to `rtc.offer`); G2 ordered channel ⇒ TCP head-of-line blocking;
G3 decoder hardcodes `avc1.42E01E`, H.265/AV1 never decoded to canvas; G4 negotiated H.265/AV1 fall
through to tile-diff (never encoded); G5 receiver `lossRate` hardcoded 0, no NACK sender; G6 legacy
fps-first ABR drives the timer while `BitrateAbrV2` is advisory-only; G8 `diag.latency` hardcodes
capture/render/jitter; G9 Google-STUN-only, no TURN; G10 XOR FEC over ordered WS buys ≈0. §4.9 orders the fixes.

### §4.3 Five weak-network profiles (normative impairments)

| Profile | One-way delay | Jitter | Loss | Rate cap | Reorder/dup | RTT nom. |
|---|---|---|---|---|---|---|
| **P1 LAN** | 0.2 ms | ±0.1 ms | 0% | unshaped | — | ≈0.4 ms |
| **P2 Fiber** | 10 ms | ±2 ms corr25% | 0.1% | 100 Mbit/s | 5% | ≈20 ms |
| **P3 4G LTE** | 35 ms | ±12 ms corr25% | 1.0% | 12 Mbit/s ±30% (sinusoid) | 10% / 0.1% | ≈70–90 ms |
| **P4 Congested WiFi** | 20 ms + bufferbloat queue | ±30 ms corr50% | 2.0% | 6 Mbit/s + 80% cross-traffic | 25% / 0.5% | ≈80 ms →250 ms spikes |
| **P5 10% Burst Loss** | 25 ms | ±8 ms corr25% | Gilbert–Elliott `gemodel 1% 99% 90% 40%` (avg ≈10%, burst ≈10 pkt) | 25 Mbit/s | 10% | ≈50 ms + stalls |

Reference `netem` commands + P4 cross-traffic (iperf3 UDP pre-started) in report 06 §2.1 — harness-owned
veth only, never the default route. Transitions P2→P3 / P3→P2 at t=30 s of 90 s runs; P2P-kill trials from P2/P3.

### §4.4 Master pass-gate matrix (condensed; `—` = report-only)

| Gate | P1 LAN | P2 Fiber | P3 4G | P4 WiFi | P5 Burst |
|---|---|---|---|---|---|
| G2G p50/p95 | ≤9/**16 ms** | ≤22/**35 ms** | ≤60/75 ms | ≤95/110 ms | ≤85/140 ms |
| Rendered ratio | ≥99.5% | ≥99% | ≥96% | ≥93% | ≥85% |
| Freezes (gap>2.5×period) | 0/min | ≤1/min ≤50 ms | ≤2/min ≤120 ms | ≤3/min ≤200 ms | ≤4/min ≤400 ms; **zero >1 s everywhere** |
| Corrupt rendered | 0 | 0 | 0 (conceal ≤1f) | 0 | 0 |
| FEC singleton recovery | ≥99% | ≥98% | ≥95% | ≥90% | ≥70% |
| FEC packet recovery (RTX off) | ≥99% | ≥90% | ≥80% | ≥65% | **≥50%** interleaved (consecutive ≈35–40% ⇒ FAIL-loud) |
| RTX ≤1 RTT (FEC off) | ≥99% | ≥95% | ≥95% | ≥90% | ≥85% ≤2 RTT |
| Residual after FEC+RTX | ≤0.01% | ≤0.05% | ≤0.3% | ≤0.8% | ≤2.0%, PLI→keyframe ≤500 ms |
| PLI discipline | ≤1/episode, ≥500 ms apart; keyframe ≤100 ms | ≤150 ms | ≤250 ms | ≤300 ms | ≤500 ms |
| ABR step convergence | — | ≤2 s | ≤3 s | ≤3 s | ≤5 s |
| Queue delay p95 | ≤1 ms | ≤5 ms | ≤25 ms | ≤40 ms | ≤25 ms |
| P2P→relay failover (hot) | **≤50 ms p95, 20/20, all profiles** | | | | |
| Input echo p95 | ≤20 ms | ≤40 ms | ≤95 ms | ≤130 ms | ≤110 ms |

Verdict `PASS` = every normative cell in **3 consecutive runs** (median-of-3, no >1 s freeze).
Derivations: XOR K=10 recovery ≈`(1−p)^(K−1)` (p=1%→91%, 2%→83%, 10%→39%); P5 therefore **mandates
interleaved grouping + adaptive K→5 above 3% loss** (≈65% before parity loss) + RTX/PLI — 2-parity is
out of v9 gate scope (`repairIdx` reserved). **ABR ramp warning:** shipped `BitrateAbrV2` (+8%/1.5 s)
needs ≈54 s for 0.5→8 Mbit/s vs ≤3 s gate ⇒ prescribed fix: +30% probes (loss<0.5% ∧ gradient≤0 ×3),
+50% when queue p95 <10 ms; receiver-measured loss replaces hardcoded 0; oscillation ≤1 tier/5 s.
NAT gates: full/restricted-cone ≥99% ≤1.0 s; port-restricted ≥97% ≤1.5 s; one-symmetric ≥95% via TURN
≤2.0 s; both-symmetric/double-NAT relay ≥99% ≤2.0 s; TURN-down → pool select. Failover clock:
`t0`=impairment, `t1`=first relay frame *rendered*; hot mode (pre-warmed dual-send, hub seq-suppress,
20 ms media-gap watchdog, ≤1 extra keyframe, no renegotiation/re-handshake) is normative for ≤50 ms
with relay one-way ≤25 ms; cold mode (≤150 ms + first-frame-within-1-RTT) reported honestly elsewhere.

### §4.5 Competitive scorecard (YoYo = §4.2–§4.4 targets, not shipped claims)

Legend 🚀 gate-leading · ✅ strong · ⚠️ partial/paid · ❌ absent · ❓ unpublished.
Competitor performance cells are *classes* for the §4.6 bake-off, not measurements.

| Capability | YoYoRemote v9 (target) | UU Remote 4.50 | Parsec | Sunshine+Moonlight | RustDesk | AnyDesk | ToDesk |
|---|---|---|---|---|---|---|---|
| G2G LAN p95 1080p HW | 🚀 ≤16 ms pipeline @144 Hz | ✅ WebRTC pipeline `[OBSERVED]`; № ❓ | ✅ GPU pipeline `[PUBLIC]`; № ❓ | ✅ class-leading LAN `[PUBLIC]`; № ❓ | ⚠️ `[PUBLIC]` | ⚠️ DeskRT `[PUBLIC]` | ⚠️ `[PUBLIC]` |
| WAN scaling (RTT 20 ms) | 🚀 ≤35 ms + formula | ✅ GoogCC+pacing `[OBSERVED]` | ✅ `[PUBLIC]` | ⚠️ LAN-first `[PUBLIC]` | ⚠️ relay-dep. `[PUBLIC]` | ✅ relay net `[PUBLIC]` | ⚠️ `[PUBLIC]` |
| Weak-net FEC | 🚀 XOR+governor+interleave | ✅ FlexFEC family `[OBSERVED]` | ✅ `[PUBLIC]` | ❌ bare RTP `[PUBLIC]` | ❓ | ❓ | ❓ |
| NACK/RTX + PLI/FIR | 🚀 256f ring, throttled PLI | ✅ counters `[OBSERVED]` | ✅ `[PUBLIC]` | ❌ keyframe-on-loss | ⚠️ `[PUBLIC]` | ❓ | ❓ |
| CC / ABR convergence | 🚀 ≤2–3 s steps | ✅ GoogCC `[OBSERVED]` | ✅ `[PUBLIC]` | ⚠️ no GCC `[PUBLIC]` | ⚠️ `[PUBLIC]` | ⚠️ `[PUBLIC]` | ⚠️ `[PUBLIC]` |
| Bufferbloat resistance | 🚀 queue p95 gates | ✅ pacing `[OBSERVED]` | ✅ `[PUBLIC]` | ⚠️ LAN assumption | ❓ | ❓ | ❓ |
| HW codec matrix | 🚀 probed H.264/H.265/AV1 + tile | ✅ NVENC/QSV/AMF/D3D11 `[OBSERVED]` (no HW AV1-enc, §1) | ✅ `[PUBLIC]` | ✅ NVENC/QSV/AMF/VA-API `[PUBLIC]` | ✅ platform-dep. `[PUBLIC]` | ✅ proprietary | ✅ HW-first `[PUBLIC]` |
| HDR/10-bit/444 | 🚀 P010 ladder where probed | ✅ scRGB→P010 `[OBSERVED]` | ⚠️ varies `[PUBLIC]` | ⚠️ HDR yes, 444 non-mainline `[PUBLIC]` | ⚠️ `[PUBLIC]` | ⚠️ tiers | ⚠️ tiers |
| HW cursor + shape | 🚀 `CURSOR_SHAPE` bypass | ✅ GPU blend+shape `[OBSERVED]` | ✅ `[PUBLIC]` | ⚠️ sys cursor | ⚠️ | ⚠️ | ⚠️ |
| NAT + failover | 🚀 §4.4 NAT + ≤50 ms hot | ✅ mature; wire ❓ `[INFERRED]` | ✅ `[PUBLIC]` | ❌ LAN/VPN-centric `[PUBLIC]` | ✅ hbbs/hbbr `[PUBLIC]` | ✅ global relay `[PUBLIC]` | ✅ `[PUBLIC]` |
| QUIC media plane | ⚠️ evaluated, not claimed | ⚠️ ngtcp2 linked; DC role now `[OBSERVED]` (§2.3), media claim ❌ | ❌ custom UDP | ❌ RTSP/RTP | ❌ | ❌ | ❌ |
| Self-host / residency | 🚀 full TS stack | ❌ NetEase cloud `[INFERRED]` | ⚠️ cloud-managed | ✅ self-hosted | ✅ hbbs/hbbr | ✅ on-prem | ⚠️ priv. tiers |
| OSS auditability | 🚀 TS + harness | ❌ closed | ❌ closed SaaS | ✅ OSS | ✅ OSS core | ❌ closed | ❌ closed |
| Public weak-net evidence | 🚀 this spec + harness | ❌ none | ❌ none | ⚠️ community | ⚠️ community | ❌ | ❌ |

**Decisive-win criteria (falsifiable):** under the identical §4.6 harness/profiles/hardware, YoYo wins iff
(a) YoYo passes all P2–P5 gates while the competitor fails ≥1 normative gate in-profile, **or** (b) both
pass but YoYo p95 G2G is ≥20% lower in ≥3 profiles with none ≥10% worse. LAN-only wins don't count —
the decisive surface is P3/P4/P5 + failover + NAT. **Bake-off:** two documented hosts, netem at the
competitor's egress, 1080p60 best-available codec, 90 s×3/profile, frame-counter watermark G2G (or
240 fps camera spot-check ≥300 samples); unextractable closed-transport metrics stay ❓ with observed
freeze/ratio/G2G verdicts — never inferred FEC claims.

### §4.6 Harness & implementation order (`PRESCRIBED`)

`packages/agent/src/v9-weaknet-harness.ts` (profiles, `ProxyShaper` seeded default-CI +
`NetemShaper` rootful, frame stamps, FEC/RTX/ABR/failover/NAT collectors, pure `evaluateGates()`,
`v9-weaknet-report@1`) + `scripts/v9-weaknet-bench.ts` (exit 0 pass/1 gate-fail/2 env-missing;
`--selftest`, `--gate-set strict|report`) + `benchmark.ts` untouched (payload gates stay blocking).
Instrumentation joins stamps on `seq` via additive side-channel; receiver seq-gap accounting emits
real `lossRate`/NACK/PLI; watermark scene (frame counter + cursor blink) gives stamp-independent G2G.
Fixtures spec'd: coturn fragment (`:3478/:5349`, HMAC-ephemeral, 49152–65535, no-multicast, denied-peers).

Order (gate-blockers first): ① receiver loss+NACK/PLI (G5) → ② frame stamps, kill hardcoded diag (G8) →
③ agent→unordered-DC media (G1/G2/G10) → ④ wire negotiated codecs to encoders (G4) → ⑤ generalized
WebCodecs decoder (G3) → ⑥ ABR actuates + ramp fix + zero-copy/vsync pacing (G6) → ⑦ self-hosted
STUN+TURN, drop Google default (G9) → ⑧ FEC interleave/adaptive-K → ⑨ hot-standby dual-send + watchdog.
`--gate-set strict` full-matrix nightly = **v9 release gate**; >10% p95 regression blocks merge.

---

## §5 Honest Remaining Unknowns

### §5.1 Method boundary (what "static-only clean-room" means here)

Providerless REA inspectors + `strings`/`objdump` + INF text + DEX-structure parsing only.
`rea analyze`/`search` deep providers (Ghidra/Hopper/IDA/JADX/Kuna) were **unavailable**
(`healthy=false`, `missing_analysis_engine`/`provider_unavailable`); **no function was decompiled,
no XREF/call-graph inspected, no binary executed, no driver loaded, no network observed.**
Presence/naming claims rest on PE tables, RTTI/log literals, INF text, and DEX `class_defs` —
they establish structure, not exact control flow or runtime reachability. Negative claims
(no standby transport, no tray imports, no `MouseMode` enum) are *bounded absences in the scanned
surface*, flagged provisional where noted. Authenticode presence ≠ validity (REA does not verify).
This wave also does not assert reverse-engineering/legal conclusions.

### §5.2 Still `[UNKNOWN]` inside Wave-1 scope

| Domain | Still unknown | Would close it |
|---|---|---|
| Transport (01) | TURN/STUN fleet topology, credential lifetime, `relay_ins_type` enum; numeric auto-switch thresholds; hole-punch magic value + timing/epochs + socket route; per-channel QUIC/KCP/SCTP assignment; `x-uuremote-*` value encoding; `dual negotiate` semantics; ngtcp2 0-RTT/migration/DATAGRAM *use*; make-before-break absence (provisional) | Server artifacts / runtime capture / disassembly — all out of clean-room scope; v9 uses own names/RFC mechanisms regardless |
| Codecs/HDR (02) | Numeric NVENC preset, QSV GOP/RefDist, AMF preset values, VBV/GOP sizes; `--batch <impl>` token spellings; HEVC HDR-SEI emission; `set_max_decoder_cap` ceiling; Linux/macOS UU binaries (VAAPI/VT real paths, if any) | Ghidra decompile of `TestEncoderCombo`/`InitEncode` (Wave-2 candidate); v9 prescribes verified values instead |
| Android (03) | Method bodies (gesture tables, injection path, capability-JSON schema, `cc/L3` layouts); TV activity↔`LEANBACK_LAUNCHER` binding; encrypted `39285EFA.dex` contents/loader semantics; `StreamerTextureCallback` definition site; `Exchange*` dlopen-vs-linktime; `PeerUnavailableReason` values; `OnCursorChange/OnMuMuData` Java entry | JADX + R8 `mapping.txt`, or loader decrypt trace; pure-TS label table covers v9 need |
| Tray/installer (04) | NSIS script text (start type/account/failure delays, firewall steps, survey flow); localized tray captions/tooltip/balloons; Safe-Lock PIN UX; `GameViewerHealthd.exe` supervision role; `LogEx`/`nsDialogs` internals (assumed stock) | Outer-installer script extraction; Healthd as separate target |
| Drivers (05) | All IOCTL numbers/payloads (`Nevaudiosdk`↔`nevaudio.sys`, raw-PDO channel); IddDriver EDID/mode contents; KS pin formats; uuycinput report IDs/absolute mapping; SDK ordinal names; `.sig` format; `uuycinputmf` entry multiplexing | Ghidra/IDA or Windows runtime (out of scope); v9.2+ drivers designed from capability classes only |
| SLA (06) | All competitor latency/FEC numbers (`[PUBLIC]`/`[UNKNOWN]` until bake-off); UU GoogCC constants, FEC params, wire behavior | §4.5 bake-off harness on comparable hardware; gate *outcomes*, never cloned parameters |

Redaction carried forward: report 01 §5 records the *existence* of a token-shaped literal adjacent
to a whoami/echo endpoint in `streamer.dll` (explaining an `X-AUTH-TOKEN` header string) — value
withheld everywhere, including this synthesis.

### §5.3 v8 unknowns carried forward untouched (outside Wave-1 scope)

CLI/IPC endpoints + numeric exit codes; terminal mux/framing/`--attempt-token`; guest-assist
`connect_id` lengths + `control_mode/upload_sign` schemas + TTLs; file-transfer block sizes/enums/
SPEEDY/aria2 params; RemoteApp REST payloads + MuMu channel; Healthd port/token/schema + SAS
mechanism + `.sig` path; WebView TLB/`CallbackParams` + three cable details; UU wire crypto/key
exchange/forward secrecy, enterprise SSO forcing, CIDR existence, watermark presence, compliance
claims. v8 dispositions (YoYo-defined semantics, no guessed backfill) apply verbatim. Wave-1
resolves *only* the §0.3 rows — synthesis must not be read as closing the v8 master unknowns list.

### §5.4 Compliance statement

This document records **behavioral contracts** — endpoint paths, field/method names, state names,
capability shapes, public SDK/OS API surfaces — observed in lawfully-held local samples by static
means. No proprietary code, assets, icons, private wire bytes-as-implementation, IOCTL tables, or
secret material is reproduced or lifted; a token-like literal was observed and withheld. Every v9
blueprint above (§1.9, §2.7, §3.4/§3.6/§3.7, §4.6) is original YoYoRemote design from public RFCs/OS
APIs and *gated behavior shapes*, with `PRESCRIBED` values marked as v9 choices, never UU claims.
No UU/NetEase/Nefarius binary, INF hardware ID, SDK ordinal, control string, or GUID is to be reused.

---

*Synthesis: Wave 2A `v9-rea-synthesis` · Inputs: `.re/evidence/v9/01–06` (6 reports) +
`docs/re-deep-audit-v8.md` (baseline/unknowns) · Evidence: 83 unique full-length REA `evidence_id`s +
1 verbatim truncated ID + 17,792-class JADX-free DEX census · Sole edit target:
`docs/re-deep-audit-v9.md`.*
