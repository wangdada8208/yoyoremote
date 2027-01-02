/* YoYoRemote v9 controller — zero-build browser WebRTC P2P client.
 *
 * UMD: window.YoYoWebRtcV9 in a classic <script>, module.exports under Node.
 * No bundler, no dependencies, no syntax beyond what a modern browser /
 * Node vm parses directly.
 *
 *   - Server-driven ICE config: applies `rtc.ice.config` (STUN servers +
 *     iceTransportPolicy) and `rtc.turn.credentials` (ephemeral HMAC TURN
 *     username/credential/urls) instead of any hardcoded STUN.
 *   - Dual DataChannels on one RTCPeerConnection:
 *       yoyo-media  { ordered:false, maxRetransmits:0 }  binary frames,
 *                   droppable, ultra-low latency (no head-of-line blocking)
 *       yoyo-ctrl   { ordered:true }                    input/files/control
 *                   JSON, reliable, must-not-drop
 *   - Full SDP offer/answer + trickle ICE (`rtc.candidate`, legacy alias
 *     `rtc.ice`). Candidates that arrive before the remote description is
 *     set are buffered and flushed in order once it is.
 *   - Live getStats() sampling -> `rtc.stats` / `rtc.state`: candidate-pair
 *     RTT, jitter, packetsLost/loss%, bitrate, and active-path classification
 *     (p2p_direct | p2p_stun | turn_relay | ws_relay).
 *   - Make-before-break hot failover: the WebSocket relay is kept warm as
 *     standby from session start. On ICE disconnect/failure or a loss/RTT
 *     spike the mux flips P2P <-> WS-relay synchronously (target <50ms,
 *     measured and reported in `rtc.failover`), guarded by a flap-guard
 *     cooldown + max-switches window. Control messages queued while no
 *     path is open are flushed to the new path, never dropped; after a
 *     failover to WS the failed PC gets restartIce() for slow-path recovery.
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module !== "undefined" && module && module.exports) {
    module.exports = api;
  }
  root.YoYoWebRtcV9 = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var MEDIA_CHANNEL = "yoyo-media";
  var CTRL_CHANNEL = "yoyo-ctrl";
  var KEYFRAME_CHANNEL = "yoyo-keyframe";
  var KEYFRAME_MAX_RETRANSMITS = 2;

  var DEFAULT_STATS_INTERVAL_MS = 500;
  var DEFAULT_HEARTBEAT_INTERVAL_MS = 20;
  var DEFAULT_HEARTBEAT_TIMEOUT_MS = 60;
  var DEFAULT_LOSS_THRESHOLD_PCT = 15;
  var DEFAULT_RTT_THRESHOLD_MS = 1000;
  var DEFAULT_FLAP_COOLDOWN_MS = 5000;
  var DEFAULT_MAX_SWITCHES_PER_WINDOW = 3;
  var DEFAULT_SWITCH_WINDOW_MS = 60000;
  var FAILOVER_BUDGET_MS = 50;

  function nowDefault() { return Date.now(); }
  function noop() {}
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function numOr(v, dflt) { return isNum(v) ? v : dflt; }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  function resolvePCImpl(opts) {
    if (opts && opts.RTCPeerConnectionImpl) return opts.RTCPeerConnectionImpl;
    if (opts && opts.RTCPeerConnection) return opts.RTCPeerConnection;
    if (opts && opts.peerConnectionFactory) return null; // factory handled separately
    if (typeof RTCPeerConnection !== "undefined") return RTCPeerConnection;
    return null;
  }

  /* Extract "typ host|srflx|prflx|relay" from an ICE candidate string. */
  function parseCandidateType(candidateString) {
    if (typeof candidateString !== "string") return null;
    var m = candidateString.match(/\btyp\s+(\S+)/);
    if (m) {
      var t = String(m[1]).toLowerCase();
      if (t === "host" || t === "srflx" || t === "prflx" || t === "relay") return t;
    }
    return null;
  }

  function normalizeCandidateType(t, candidateString) {
    if (typeof t === "string" && t.length > 0) {
      var low = t.toLowerCase();
      if (low === "host" || low === "srflx" || low === "prflx" || low === "relay") return low;
    }
    return parseCandidateType(candidateString) || "host";
  }

  /* Active path from the selected pair's candidate types (v9-types
   * V9_ACTIVE_PATHS / V9_CANDIDATE_TYPES). Relay on either side wins;
   * host+host is a direct LAN pair; any srflx/prflx means STUN-assisted. */
  function classifyActivePath(localType, remoteType) {
    var l = normalizeCandidateType(localType, null);
    var r = normalizeCandidateType(remoteType, null);
    if (l === "relay" || r === "relay") return "turn_relay";
    if (l === "host" && r === "host") return "p2p_direct";
    return "p2p_stun";
  }

  function isP2pPath(p) {
    return p === "p2p_direct" || p === "p2p_stun" || p === "turn_relay";
  }

  /* Client states in which an existing PC is live and must NOT be torn
   * down by a duplicate start()/startOffer() for the same room. Terminal
   * states (failed / closed / idle / disconnected / relay_fallback) are
   * deliberately absent: a fresh start may legitimately replace them. */
  function isLiveP2pState(st) {
    return st === "gathering" || st === "offering" || st === "connecting" ||
      st === "checking" || st === "connected" || st === "completed" ||
      st === "degraded" || st === "new";
  }

  function warnStale(what, gen, err) {
    try {
      if (typeof console !== "undefined" && console.warn) {
        console.warn("[v9-webrtc] " + what + " ignored/rejected (pcGen=" + gen + ")" +
          (err ? ": " + (err && err.message ? err.message : String(err)) : ""));
      }
    } catch (e) { /* logging must never break signaling */ }
  }

  function isBinaryData(data) {
    if (!data || typeof data !== "object") return false;
    if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(data)) return true;
    if (typeof ArrayBuffer !== "undefined" && data instanceof ArrayBuffer) return true;
    // Cross-realm ArrayBuffer (e.g. vm contexts in tests) duck-type check.
    return typeof data.byteLength === "number" && "buffer" in data;
  }

  /* ------------------------------------------------- v10 YC chunk framing
   * Exact mirror of packages/agent/src/v10-real-webrtc.ts (RealWebRtcPeer):
   *  - frames <= 16 KiB travel as the raw YRM1 bytes (no header);
   *  - larger frames are split into <= 16 KiB SCTP messages, each carrying
   *    an 8-byte big-endian reassembly header:
   *        [0..1] "YC" magic (0x59 0x43)
   *        [2..4] totalLen u24BE   [5..6] chunkIdx u16BE   [7] frameSeq u8
   *    with CHUNK_PAYLOAD_MAX = 16384 - 8 payload bytes per chunk.
   *  - chunkIdx 0 (and any non-chunk packet) must pass straight through to
   *    onMedia untouched for legacy/partial peers; a complete chunk set
   *    reassembles out-of-order into the exact original frame.
   *  - assemblies expire after ASSEMBLY_TTL_MS and the store is capped, so
   *    a dropped UDP chunk never leaks memory.
   */
  var MEDIA_DIRECT_MAX = 16 * 1024;
  var CHUNK_WIRE_MAX = 16 * 1024;
  var REASSEMBLY_HEADER_LEN = 8;
  var CHUNK_PAYLOAD_MAX = CHUNK_WIRE_MAX - REASSEMBLY_HEADER_LEN;
  var REASSEMBLY_MAGIC_0 = 0x59; // "Y"
  var REASSEMBLY_MAGIC_1 = 0x43; // "C"
  var MAX_ASSEMBLED_LEN = 16 * 1024 * 1024;
  var ASSEMBLY_TTL_MS = 400;
  var MAX_ASSEMBLIES = 32;

  function isYcChunk(bytes) {
    return !!bytes && bytes.length >= REASSEMBLY_HEADER_LEN &&
      bytes[0] === REASSEMBLY_MAGIC_0 && bytes[1] === REASSEMBLY_MAGIC_1;
  }

  /* Manual UTF-8 codec fallbacks: some vm test sandboxes expose no
   * TextEncoder/TextDecoder globals. Prefer the platform codecs.
   */
  function encodeUtf8(str) {
    if (typeof TextEncoder !== "undefined") {
      try { return new TextEncoder().encode(str); } catch (e) { /* manual below */ }
    }
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var cp = str.codePointAt(i);
      if (cp > 0xffff) i++; // skip low surrogate
      if (cp < 0x80) bytes.push(cp);
      else if (cp < 0x800) { bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)); }
      else if (cp < 0x10000) { bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)); }
      else { bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)); }
    }
    var out = new Uint8Array(bytes.length);
    for (var j = 0; j < bytes.length; j++) out[j] = bytes[j];
    return out;
  }

  function decodeUtf8(bytes) {
    if (typeof TextDecoder !== "undefined") {
      try { return new TextDecoder().decode(bytes); } catch (e) { /* manual below */ }
    }
    var s = "";
    var i = 0;
    while (i < bytes.length) {
      var b0 = bytes[i];
      var cp, len;
      if (b0 < 0x80) { cp = b0; len = 1; }
      else if ((b0 & 0xe0) === 0xc0) { cp = b0 & 0x1f; len = 2; }
      else if ((b0 & 0xf0) === 0xe0) { cp = b0 & 0x0f; len = 3; }
      else { cp = b0 & 0x07; len = 4; }
      for (var k = 1; k < len && i + k < bytes.length; k++) cp = (cp << 6) | (bytes[i + k] & 0x3f);
      i += len;
      if (cp > 0xffff) {
        cp -= 0x10000;
        s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      } else {
        s += String.fromCharCode(cp);
      }
    }
    return s;
  }

  function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function copyU8(bytes, off, len) {
    var out = new Uint8Array(len);
    out.set(bytes.subarray(off, off + len));
    return out;
  }

  /* Normalize an inbound DataChannel message to a plain Uint8Array view
   * over its own backing buffer copy. ArrayBuffer messages arrive with
   * byteOffset 0; Uint8Array/Blob-ish views are re-based so the 8-byte
   * chunk header always sits at offset 0. */
  function toU8(data) {
    if (!isBinaryData(data)) return null;
    if (typeof ArrayBuffer !== "undefined" && data instanceof ArrayBuffer) {
      return new Uint8Array(data);
    }
    if (ArrayBuffer.isView && ArrayBuffer.isView(data)) {
      var src = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      var out = new Uint8Array(src.length);
      out.set(src);
      return out;
    }
    // Cross-realm ArrayBuffer duck-type (vm test contexts).
    if (typeof data.byteLength === "number" && data.buffer) {
      try { return new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength); } catch (e) { return null; }
    }
    return null;
  }

  function WebRtcP2pClient(opts) {
    opts = opts || {};
    this._now = typeof opts.now === "function" ? opts.now : nowDefault;
    this._setInterval = opts.setInterval || function (fn, ms) { return setInterval(fn, ms); };
    this._clearInterval = opts.clearInterval || function (id) { return clearInterval(id); };
    this._pcFactory = typeof opts.peerConnectionFactory === "function" ? opts.peerConnectionFactory : null;
    this._pcImpl = resolvePCImpl(opts);
    this.supported = !!(this._pcImpl || this._pcFactory);

    this.getSocket = typeof opts.getSocket === "function" ? opts.getSocket : function () { return null; };
    this._sendSignalOpt = typeof opts.sendSignal === "function" ? opts.sendSignal
      : typeof opts.send === "function" ? opts.send
      : typeof opts.signalSend === "function" ? opts.signalSend : null;
    this._onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;
    this._wsRelaySend = typeof opts.wsRelaySend === "function" ? opts.wsRelaySend
      : typeof opts.sendViaWs === "function" ? opts.sendViaWs : null;
    this.onSignal = typeof opts.onSignal === "function" ? opts.onSignal : noop;
    this.onMedia = typeof opts.onMedia === "function" ? opts.onMedia : noop;
    this.onControl = typeof opts.onControl === "function" ? opts.onControl : noop;
    this.onMessage = typeof opts.onMessage === "function" ? opts.onMessage : noop;
    this.onStats = typeof opts.onStats === "function" ? opts.onStats : noop;
    this.onState = typeof opts.onState === "function" ? opts.onState : noop;
    this.onFailover = typeof opts.onFailover === "function" ? opts.onFailover : noop;
    this.onBadge = typeof opts.onBadge === "function" ? opts.onBadge : noop;
    this._getRoomId = typeof opts.getRoomId === "function" ? opts.getRoomId : null;
    this.roomId = opts.roomId || (this._getRoomId ? this._getRoomId() : null) || null;

    this.autoFailover = opts.autoFailover !== false;
    this.statsIntervalMs = numOr(opts.statsIntervalMs, DEFAULT_STATS_INTERVAL_MS);
    this.heartbeatIntervalMs = numOr(opts.heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimeoutMs = numOr(opts.heartbeatTimeoutMs, DEFAULT_HEARTBEAT_TIMEOUT_MS);
    this._heartbeatEnabled = opts.heartbeatEnabled !== false;
    this.enableTurnStandby = !!opts.enableTurnStandby;
    this.lossThresholdPct = numOr(opts.lossThresholdPct, DEFAULT_LOSS_THRESHOLD_PCT);
    this.rttThresholdMs = numOr(opts.rttThresholdMs, DEFAULT_RTT_THRESHOLD_MS);
    this.flapCooldownMs = numOr(opts.flapCooldownMs, DEFAULT_FLAP_COOLDOWN_MS);
    this.maxSwitchesPerWindow = numOr(opts.maxSwitchesPerWindow, DEFAULT_MAX_SWITCHES_PER_WINDOW);
    this.switchWindowMs = numOr(opts.switchWindowMs, DEFAULT_SWITCH_WINDOW_MS);
    this._statsPollingEnabled = opts.statsPolling !== false;

    this.iceTransportPolicy = "all";
    this._iceServers = [];
    this._turnCredentials = null;
    if (Array.isArray(opts.iceServers)) this._iceServers = opts.iceServers.slice();
    if (opts.iceTransportPolicy === "relay" || opts.iceTransportPolicy === "all") {
      this.iceTransportPolicy = opts.iceTransportPolicy;
    }

    this.pc = null;
    // `_pc` mirrors `pc` (canonical name kept for external probes); every
    // new RTCPeerConnection bumps `_pcGen` so stale async offer/answer/
    // candidate callbacks from a torn-down generation are ignored instead
    // of being misapplied to the current PC (Chrome↔werift DTLS churn).
    this._pc = null;
    this._pcGen = 0;
    this._pcRoomId = null;
    this._offerSdp = null;
    this.mediaChannel = null;
    this.ctrlChannel = null;
    this.keyframeChannel = null;
    this.dataChannels = { media: null, ctrl: null, keyframe: null };
    this.channels = this.dataChannels;

    // Pre-connected TURN standby RTCPeerConnection (iceTransportPolicy:"relay")
    this.standbyPc = null;
    this._standbyPcGen = 0;
    this.standbyMediaChannel = null;
    this.standbyCtrlChannel = null;
    this.standbyKeyframeChannel = null;
    this.standbyState = "idle";
    this.standbyReady = false;
    this.usingStandby = false;
    this._standbyRemoteDescriptionSet = false;
    this._standbyPendingCandidates = [];
    this._standbyMediaAssembly = new Map();
    this._standbyCtrlAssembly = new Map();
    this._standbyKeyframeAssembly = new Map();

    // 20ms heartbeat state (primary + standby)
    this._heartbeatTimer = null;
    this._hbSeq = 0;
    this._primaryHbLastSentAt = 0;
    this._primaryHbLastPongAt = 0;
    this._primaryHbPendingSeq = 0;
    this._primaryHbMissed = 0;
    this._standbyHbLastSentAt = 0;
    this._standbyHbLastPongAt = 0;
    this._standbyHbPendingSeq = 0;
    this._standbyHbMissed = 0;
    this._seenCtrlSeqs = new Set();
    this._seenCtrlSeqOrder = [];

    this.activePath = "ws_relay";
    this.p2pActive = false;
    this.state = "new";
    this.destroyed = false;
    this.flapLatched = false;

    this.sentSignals = [];
    this._pendingCandidates = [];
    this._remoteDescriptionSet = false;
    this.pendingControlQueue = [];
    this._lastStats = null;
    this._lastStatsSample = null;
    this._lastSelectedPair = null;
    this._lastStateKey = null;
    this._statsTimer = null;
    this._lossSpikeSamples = 0;
    // v10 YC reassembly stores (media binary frames, keyframe binary frames, + ctrl JSON text).
    this._mediaAssembly = new Map();
    this._keyframeAssembly = new Map();
    this._ctrlAssembly = new Map();
    this._mediaFrameSeqOut = 0;
    this._ctrlFrameSeqOut = 0;

    this.switchTimestamps = [];
    this.lastSwitchAt = 0;
    this.failoverCount = 0;
    this.blockedSwitchCount = 0;
    this.droppedMediaCount = 0;
    this.counters = {
      attempted_switch_cnt: 0,
      success_switched_cnt: 0,
      attempted_auto_switch_cnt: 0,
      success_auto_switched_cnt: 0,
      blocked_by_flap_guard_cnt: 0,
    };

    // WS relay standby is warm from the start whenever the socket (or an
    // injected relay sender) is usable; failover is then a pointer flip.
    this.wsStandbyWarm = this.isWsRelayWarm();
  }

  WebRtcP2pClient.prototype._room = function () {
    var room = this.roomId;
    if (!room && this._getRoomId) room = this._getRoomId();
    return room || "";
  };

  WebRtcP2pClient.prototype.setRoomId = function (roomId) { this.roomId = roomId || null; };

  /* True iff `pc`/`gen` still describe the current PC generation. Async
   * signaling callbacks capture (pc, gen) at entry and re-check before
   * touching shared state, so a torn-down PC's late createOffer/answer/
   * candidate work can never land on its replacement. */
  WebRtcP2pClient.prototype._isCurrentGen = function (pc, gen) {
    if (this.destroyed) return false;
    if (pc && this.pc !== pc) return false;
    if (gen !== undefined && gen !== null && gen !== this._pcGen) return false;
    return true;
  };

  WebRtcP2pClient.prototype.getPcGen = function () { return this._pcGen; };

  WebRtcP2pClient.prototype.isWsRelayWarm = function () {
    if (this._wsRelaySend) return true;
    var ws = null;
    try { ws = this.getSocket(); } catch (e) { ws = null; }
    if (!ws) return false;
    return ws.readyState === undefined || ws.readyState === 1;
  };

  /* ---------------------------------------------------------- ICE config */

  WebRtcP2pClient.prototype.buildRtcConfig = function (policyOverride) {
    var servers = [];
    for (var i = 0; i < this._iceServers.length; i++) {
      var s = this._iceServers[i];
      if (!s || !s.urls) continue;
      var copy = { urls: s.urls.slice() };
      if (s.username !== undefined) copy.username = s.username;
      if (s.credential !== undefined) copy.credential = s.credential;
      servers.push(copy);
    }
    var policy = policyOverride || this.iceTransportPolicy || "all";
    if (policy !== "relay" && policy !== "all") policy = "all";
    return { iceServers: servers, iceTransportPolicy: policy, bundlePolicy: "max-bundle" };
  };

  WebRtcP2pClient.prototype.applyIceConfig = function (msg) {
    if (!msg || typeof msg !== "object") return this.buildRtcConfig();
    if (Array.isArray(msg.iceServers)) {
      this._iceServers = msg.iceServers.slice();
    }
    if (msg.iceTransportPolicy === "relay" || msg.iceTransportPolicy === "all") {
      this.iceTransportPolicy = msg.iceTransportPolicy;
    }
    // Re-apply previously received TURN credentials on top of the new list.
    if (this._turnCredentials) this._mergeTurnCredentials();
    return this.buildRtcConfig();
  };

  WebRtcP2pClient.prototype.applyTurnCredentials = function (msg) {
    if (!msg || typeof msg !== "object") return this.buildRtcConfig();
    this._turnCredentials = {
      username: msg.username,
      credential: msg.credential,
      urls: Array.isArray(msg.urls) ? msg.urls.slice() : [],
      ttlSec: msg.ttlSec,
      expiresAt: msg.expiresAt,
      region: msg.region,
    };
    this._mergeTurnCredentials();
    return this.buildRtcConfig();
  };

  WebRtcP2pClient.prototype._mergeTurnCredentials = function () {
    var cred = this._turnCredentials;
    if (!cred || cred.urls.length === 0) return;
    var kept = [];
    for (var i = 0; i < this._iceServers.length; i++) {
      var s = this._iceServers[i];
      var allTurn = s && Array.isArray(s.urls) && s.urls.length > 0 &&
        s.urls.every(function (u) { return typeof u === "string" && (u.indexOf("turn:") === 0 || u.indexOf("turns:") === 0); });
      if (!allTurn) kept.push(s);
    }
    var entry = { urls: cred.urls.slice() };
    if (cred.username !== undefined) entry.username = cred.username;
    if (cred.credential !== undefined) entry.credential = cred.credential;
    kept.push(entry);
    this._iceServers = kept;
  };

  /* -------------------------------------------------------------- signals */

  WebRtcP2pClient.prototype._sendSignal = function (msg) {
    var full = { v: 1, roomId: this._room() };
    for (var k in msg) {
      if (Object.prototype.hasOwnProperty.call(msg, k)) full[k] = msg[k];
    }
    if (msg.roomId !== undefined) full.roomId = msg.roomId;
    this.sentSignals.push(full);
    if (this.sentSignals.length > 500) this.sentSignals.splice(0, this.sentSignals.length - 500);
    var sent = false;
    if (this._sendSignalOpt) {
      try { sent = this._sendSignalOpt(full) !== false; } catch (e) { sent = false; }
    } else {
      var ws = null;
      try { ws = this.getSocket(); } catch (e) { ws = null; }
      if (ws && ws.readyState === 1 && typeof ws.send === "function") {
        try { ws.send(JSON.stringify(full)); sent = true; } catch (e) { sent = false; }
      }
    }
    try { this.onSignal(full); } catch (e) {}
    if (this._onEvent) { try { this._onEvent(full); } catch (e) {} }
    return sent;
  };

  WebRtcP2pClient.prototype.sendSignal = function (msg) { return this._sendSignal(msg); };

  /* ----------------------------------------------------------- lifecycle */

  WebRtcP2pClient.prototype._createPC = function (config) {
    if (this._pcFactory) return this._pcFactory(config);
    if (!this._pcImpl) return null;
    return new this._pcImpl(config);
  };

  /* v10 brief alias: startOffer(roomId?, opts?) === start(roomId, opts).
   * Idempotent for the same room (see start): a second call while the
   * current PC is gathering/connecting/connected is a no-op, so the
   * v9 + v10 startup paths can never emit competing offers. */
  WebRtcP2pClient.prototype.startOffer = function (roomId, opts) { return this.start(roomId, opts); };

  WebRtcP2pClient.prototype.start = function (roomId, opts) {
    var force = opts === true || !!(opts && opts.force === true);
    var targetRoom = roomId || this._room() || "";
    // Exactly-once per room: if a live PC already exists for this room,
    // keep it (and its in-flight offer/DTLS) instead of tearing it down
    // and emitting a competing offer with a fresh ICE ufrag.
    if (!force && this.pc && targetRoom && this._pcRoomId === targetRoom &&
        isLiveP2pState(this.state) && !this.destroyed) {
      if (roomId) this.roomId = roomId;
      return true;
    }
    if (roomId) this.roomId = roomId;
    this.destroyed = false;
    this.wsStandbyWarm = this.isWsRelayWarm();
    if (!this.supported) {
      // Graceful WS-only fallback: no RTCPeerConnection (old browser,
      // insecure context, Node). Stay on the warm WS relay, never throw.
      this.activePath = "ws_relay";
      this.p2pActive = false;
      this._emitState("relay_fallback", "ws_relay", null);
      this._badge();
      return false;
    }
    this.closePcOnly();
    var self = this;
    var pc = null;
    try {
      pc = this._createPC(this.buildRtcConfig());
    } catch (e) {
      pc = null;
    }
    if (!pc) {
      this.supported = false;
      return this.start(roomId);
    }
    this.pc = pc;
    this._pc = pc;
    this._pcGen += 1;
    this._pcRoomId = targetRoom || this._room() || null;
    this._offerSdp = null;
    var gen = this._pcGen;
    this._remoteDescriptionSet = false;
    this._wirePc(pc, this._room());

    // Offerer side creates channels before the offer: media is
    // unordered/unreliable, control ordered/reliable, keyframe is
    // unordered with bounded partial reliability.
    try {
      this.mediaChannel = pc.createDataChannel(MEDIA_CHANNEL, { ordered: false, maxRetransmits: 0 });
    } catch (e) { this.mediaChannel = null; }
    try {
      this.ctrlChannel = pc.createDataChannel(CTRL_CHANNEL, { ordered: true });
    } catch (e) { this.ctrlChannel = null; }
    try {
      this.keyframeChannel = pc.createDataChannel(KEYFRAME_CHANNEL, { ordered: false, maxRetransmits: KEYFRAME_MAX_RETRANSMITS });
    } catch (e) { this.keyframeChannel = null; }
    this.dataChannels.media = this.mediaChannel;
    this.dataChannels.ctrl = this.ctrlChannel;
    this.dataChannels.keyframe = this.keyframeChannel;
    if (this.mediaChannel) this._wireChannel(this.mediaChannel, "media");
    if (this.ctrlChannel) this._wireChannel(this.ctrlChannel, "ctrl");
    if (this.keyframeChannel) this._wireChannel(this.keyframeChannel, "keyframe");

    var started = false;
    var offerPromise = null;
    try { offerPromise = pc.createOffer(); } catch (e) { offerPromise = null; }
    Promise.resolve(offerPromise)
      .then(function (offer) {
        if (!self._isCurrentGen(pc, gen)) return undefined;
        return pc.setLocalDescription(offer);
      })
      .then(function () {
        if (!self._isCurrentGen(pc, gen)) return;
        var desc = pc.localDescription || null;
        var sdp = desc && desc.sdp ? desc.sdp : null;
        if (!sdp && arguments.length === 0) { /* mock may resolve without body */ }
        self._offerSdp = sdp || "";
        self._sendSignal({
          type: "rtc.offer",
          roomId: self._room(),
          sdp: sdp || "",
          transportPref: "webrtc_dc",
          mediaUnordered: true,
        });
        started = true;
      })
      .catch(function (err) {
        // A stale generation's failure is expected noise; a current-gen
        // offer failure is logged, never silently swallowed.
        if (self._isCurrentGen(pc, gen)) warnStale("createOffer/setLocalDescription failed", gen, err);
      });

    this._emitState("gathering", this.activePath, null);
    if (this._statsPollingEnabled) this.startStatsPolling();
    if (this._shouldAutoStartStandby()) {
      this.startStandby(targetRoom);
    }
    this._badge();
    // createOffer is async; callers needing completion use the signal.
    return started || true;
  };

  WebRtcP2pClient.prototype._hasTurnServers = function () {
    for (var i = 0; i < this._iceServers.length; i++) {
      var s = this._iceServers[i];
      if (!s || !s.urls) continue;
      var urls = Array.isArray(s.urls) ? s.urls : [s.urls];
      for (var j = 0; j < urls.length; j++) {
        if (typeof urls[j] === "string" && (urls[j].indexOf("turn:") === 0 || urls[j].indexOf("turns:") === 0)) {
          return true;
        }
      }
    }
    return false;
  };

  WebRtcP2pClient.prototype._shouldAutoStartStandby = function () {
    if (!this.supported || this.destroyed) return false;
    if (!this.enableTurnStandby) return false;
    if (this.iceTransportPolicy === "relay") return false;
    return this._hasTurnServers();
  };

  WebRtcP2pClient.prototype.isStandbyReady = function () {
    if (!this.standbyPc) return false;
    if (this.standbyReady) return true;
    var conn = this.standbyPc.connectionState;
    var ctrlOpen = !!(this.standbyCtrlChannel && this.standbyCtrlChannel.readyState === "open");
    var mediaOpen = !!(this.standbyMediaChannel && this.standbyMediaChannel.readyState === "open");
    return (conn === "connected" || conn === "completed") || (ctrlOpen && mediaOpen) || ctrlOpen;
  };

  WebRtcP2pClient.prototype.startStandby = function (roomId) {
    if (!this.supported || this.destroyed) return false;
    if (roomId) this.roomId = roomId;
    this.closeStandbyPcOnly();
    var self = this;
    var spc = null;
    try {
      spc = this._createPC(this.buildRtcConfig("relay"));
    } catch (e) {
      spc = null;
    }
    if (!spc) return false;
    this.standbyPc = spc;
    this._standbyPcGen += 1;
    var sgen = this._standbyPcGen;
    this.standbyState = "gathering";
    this.standbyReady = false;
    this._standbyRemoteDescriptionSet = false;
    this._wireStandbyPc(spc, sgen, this._room());

    try {
      this.standbyMediaChannel = spc.createDataChannel(MEDIA_CHANNEL, { ordered: false, maxRetransmits: 0 });
    } catch (e) { this.standbyMediaChannel = null; }
    try {
      this.standbyCtrlChannel = spc.createDataChannel(CTRL_CHANNEL, { ordered: true });
    } catch (e) { this.standbyCtrlChannel = null; }
    try {
      this.standbyKeyframeChannel = spc.createDataChannel(KEYFRAME_CHANNEL, { ordered: false, maxRetransmits: KEYFRAME_MAX_RETRANSMITS });
    } catch (e) { this.standbyKeyframeChannel = null; }
    if (this.standbyMediaChannel) this._wireStandbyChannel(this.standbyMediaChannel, "media", spc, sgen);
    if (this.standbyCtrlChannel) this._wireStandbyChannel(this.standbyCtrlChannel, "ctrl", spc, sgen);
    if (this.standbyKeyframeChannel) this._wireStandbyChannel(this.standbyKeyframeChannel, "keyframe", spc, sgen);

    var offerPromise = null;
    try { offerPromise = spc.createOffer(); } catch (e) { offerPromise = null; }
    Promise.resolve(offerPromise)
      .then(function (offer) {
        if (self.destroyed || self.standbyPc !== spc || self._standbyPcGen !== sgen) return undefined;
        return spc.setLocalDescription(offer);
      })
      .then(function () {
        if (self.destroyed || self.standbyPc !== spc || self._standbyPcGen !== sgen) return;
        var desc = spc.localDescription || null;
        var sdp = desc && desc.sdp ? desc.sdp : "";
        self._sendSignal({
          type: "rtc.standby.offer",
          roomId: self._room(),
          sdp: sdp,
          transportPref: "webrtc_dc",
          mediaUnordered: true,
        });
      })
      .catch(function (err) {
        if (!self.destroyed && self.standbyPc === spc && self._standbyPcGen === sgen) {
          warnStale("standby createOffer failed", sgen, err);
        }
      });
    return true;
  };

  WebRtcP2pClient.prototype._wireStandbyPc = function (spc, sgen, roomId) {
    var self = this;
    var isCurrent = function () { return !self.destroyed && self.standbyPc === spc && self._standbyPcGen === sgen; };
    spc.onicecandidate = function (e) {
      if (!e || !isCurrent()) return;
      if (e.candidate) {
        var c = e.candidate;
        self._sendSignal({
          type: "rtc.standby.candidate",
          roomId: self._room() || roomId || "",
          candidate: c.candidate || "",
          sdpMid: c.sdpMid != null ? String(c.sdpMid) : "0",
          sdpMLineIndex: isNum(c.sdpMLineIndex) ? c.sdpMLineIndex : 0,
          candidateType: parseCandidateType(c.candidate) || "relay",
        });
      } else {
        self._sendSignal({
          type: "rtc.standby.candidate",
          roomId: self._room() || roomId || "",
          candidate: "",
          sdpMid: "0",
          sdpMLineIndex: 0,
        });
      }
    };
    spc.onconnectionstatechange = function () {
      if (!isCurrent()) return;
      self._handleStandbyPcState(spc.connectionState);
    };
    spc.oniceconnectionstatechange = function () {
      if (!isCurrent()) return;
      var st = spc.iceConnectionState;
      if (st === "connected" || st === "completed") self._handleStandbyPcState("connected");
      else if (st === "disconnected") self._handleStandbyPcState("disconnected");
      else if (st === "failed") self._handleStandbyPcState("failed");
    };
    spc.ondatachannel = function (ev) {
      if (!ev || !ev.channel || !isCurrent()) return;
      self._wireStandbyChannel(ev.channel, self._planeForLabel(ev.channel.label), spc, sgen);
    };
  };

  WebRtcP2pClient.prototype._handleStandbyPcState = function (st) {
    if (!st || this.destroyed) return;
    if (st === "connected" || st === "completed") {
      this.standbyState = "connected";
      this.standbyReady = true;
      if (this._heartbeatEnabled) this.startHeartbeat();
    } else if (st === "disconnected" || st === "failed" || st === "closed") {
      this.standbyState = st;
      this.standbyReady = false;
      if (this.usingStandby && this.activePath === "turn_relay") {
        // Standby TURN itself failed while active: fall back to WS relay.
        this._autoFailover("ice_failed");
      }
    } else {
      this.standbyState = st;
    }
  };

  WebRtcP2pClient.prototype._wireStandbyChannel = function (ch, plane, spc, sgen) {
    var self = this;
    if (!ch) return;
    var isStale = function () { return self.destroyed || self.standbyPc !== spc || self._standbyPcGen !== sgen; };
    if (plane === "media") {
      this.standbyMediaChannel = ch;
      try { ch.binaryType = "arraybuffer"; } catch (e) {}
    } else if (plane === "keyframe") {
      this.standbyKeyframeChannel = ch;
      try { ch.binaryType = "arraybuffer"; } catch (e) {}
    } else {
      this.standbyCtrlChannel = ch;
      try { ch.binaryType = "arraybuffer"; } catch (e) {}
    }
    ch.onopen = function () {
      if (isStale()) return;
      if (self.standbyCtrlChannel && self.standbyCtrlChannel.readyState === "open") {
        self.standbyReady = true;
        self.standbyState = "connected";
      }
      if (self._heartbeatEnabled) self.startHeartbeat();
      if (self.usingStandby) self._flushControlQueue();
    };
    ch.onclose = function () {
      if (isStale()) return;
      if (plane === "ctrl") self.standbyReady = false;
    };
    ch.onmessage = function (ev) {
      if (isStale()) return;
      var data = ev ? ev.data : undefined;
      if (plane === "ctrl") {
        if (self._handleHeartbeatMessage(data, "standby", ch)) return;
        if (!self.usingStandby) return;
        var cu8 = toU8(data);
        if (cu8 && isYcChunk(cu8)) {
          var cassette = self._reassemble(self._standbyCtrlAssembly, cu8);
          if (cassette === null || cassette === undefined) return;
          var ctext = null;
          try { ctext = decodeUtf8(cassette); } catch (e) { ctext = null; }
          if (self._isDuplicateControl(ctext)) return;
          try { self.onControl(ctext !== null ? ctext : cassette, ch.label); } catch (e) {}
          try { self.onMessage(ctext !== null ? ctext : cassette, ch.label); } catch (e) {}
          return;
        }
        if (self._isDuplicateControl(data)) return;
        try { self.onControl(data, ch.label); } catch (e) {}
        try { self.onMessage(data, ch.label); } catch (e) {}
        return;
      }
      if (!self.usingStandby) return;
      var u8 = toU8(data);
      var mstore = plane === "keyframe" ? self._standbyKeyframeAssembly : self._standbyMediaAssembly;
      var assembled = u8 ? self._reassemble(mstore, u8) : null;
      if (assembled !== null && assembled !== undefined) {
        try { self.onMedia(assembled, ch.label); } catch (e) {}
        try { self.onMessage(assembled, ch.label); } catch (e) {}
        return;
      }
      if (u8 && isYcChunk(u8)) return;
      try { self.onMedia(data, ch.label); } catch (e) {}
      try { self.onMessage(data, ch.label); } catch (e) {}
    };
  };

  WebRtcP2pClient.prototype._isDuplicateControl = function (data) {
    var obj = null;
    if (typeof data === "string") {
      if (data.indexOf("__yoyoCtrlSeq") === -1) return false;
      try { obj = JSON.parse(data); } catch (e) { return false; }
    } else if (data && typeof data === "object") {
      obj = data;
    }
    if (!obj || !isNum(obj.__yoyoCtrlSeq)) return false;
    var seq = obj.__yoyoCtrlSeq;
    if (this._seenCtrlSeqs.has(seq)) return true;
    this._seenCtrlSeqs.add(seq);
    this._seenCtrlSeqOrder.push(seq);
    if (this._seenCtrlSeqOrder.length > 512) {
      var oldest = this._seenCtrlSeqOrder.shift();
      this._seenCtrlSeqs.delete(oldest);
    }
    return false;
  };

  WebRtcP2pClient.prototype._handleHeartbeatMessage = function (data, which, ch) {
    var text = typeof data === "string" ? data : null;
    if (!text) return false;
    if (text.indexOf("__yoyoHb") === -1) return false;
    var obj = null;
    try { obj = JSON.parse(text); } catch (e) { return false; }
    if (!obj || typeof obj.__yoyoHb !== "string") return false;
    var now = this._now();
    if (obj.__yoyoHb === "ping") {
      try {
        if (ch && ch.readyState === "open") {
          ch.send(JSON.stringify({ __yoyoHb: "pong", seq: obj.seq, ts: obj.ts }));
        }
      } catch (e) {}
      return true;
    }
    if (obj.__yoyoHb === "pong") {
      if (which === "standby") {
        this._standbyHbLastPongAt = now;
        this._standbyHbPendingSeq = 0;
        this._standbyHbMissed = 0;
      } else {
        this._primaryHbLastPongAt = now;
        this._primaryHbPendingSeq = 0;
        this._primaryHbMissed = 0;
      }
      return true;
    }
    return false;
  };

  WebRtcP2pClient.prototype.startHeartbeat = function (intervalMs) {
    if (this._heartbeatTimer !== null || this.destroyed) return true;
    var self = this;
    var ms = numOr(intervalMs, this.heartbeatIntervalMs);
    this._heartbeatTimer = this._setInterval(function () {
      self.checkHeartbeat();
    }, ms);
    if (this._heartbeatTimer && typeof this._heartbeatTimer.unref === "function") this._heartbeatTimer.unref();
    return true;
  };

  WebRtcP2pClient.prototype.stopHeartbeat = function () {
    if (this._heartbeatTimer !== null) {
      try { this._clearInterval(this._heartbeatTimer); } catch (e) {}
      this._heartbeatTimer = null;
    }
  };

  WebRtcP2pClient.prototype.checkHeartbeat = function () {
    if (this.destroyed) return;
    var now = this._now();
    // Check primary heartbeat when primary is active
    if (isP2pPath(this.activePath) && !this.usingStandby && this.ctrlChannel && this.ctrlChannel.readyState === "open") {
      if (this._primaryHbPendingSeq > 0 && this._primaryHbLastSentAt > 0 &&
          (now - this._primaryHbLastSentAt) >= this.heartbeatTimeoutMs) {
        this._primaryHbMissed += 1;
        this._primaryHbPendingSeq = 0;
        if (this.autoFailover) {
          this._autoFailover("ice_failed");
        }
      } else if (this._primaryHbPendingSeq === 0) {
        this._hbSeq += 1;
        this._primaryHbPendingSeq = this._hbSeq;
        this._primaryHbLastSentAt = now;
        try {
          this.ctrlChannel.send(JSON.stringify({ __yoyoHb: "ping", seq: this._hbSeq, ts: now }));
        } catch (e) {}
      }
    }
    // Keep standby heartbeat warm when standby channel is open
    if (this.standbyCtrlChannel && this.standbyCtrlChannel.readyState === "open") {
      if (this._standbyHbPendingSeq > 0 && this._standbyHbLastSentAt > 0 &&
          (now - this._standbyHbLastSentAt) >= this.heartbeatTimeoutMs) {
        this._standbyHbMissed += 1;
        this._standbyHbPendingSeq = 0;
        if (this.usingStandby && this.activePath === "turn_relay" && this.autoFailover) {
          this._autoFailover("ice_failed");
        }
      } else if (this._standbyHbPendingSeq === 0) {
        this._hbSeq += 1;
        this._standbyHbPendingSeq = this._hbSeq;
        this._standbyHbLastSentAt = now;
        try {
          this.standbyCtrlChannel.send(JSON.stringify({ __yoyoHb: "ping", seq: this._hbSeq, ts: now }));
        } catch (e) {}
      }
    }
  };

  // Alias matching the older transport's vocabulary.
  WebRtcP2pClient.prototype.connect = function (roomId, opts) { return this.start(roomId, opts); };

  WebRtcP2pClient.prototype._wirePc = function (pc, roomId) {
    var self = this;
    pc.onicecandidate = function (e) {
      if (!e) return;
      if (self.pc !== pc) return; // stale PC generation: never signal its candidates
      if (e.candidate) {
        var c = e.candidate;
        self._sendSignal({
          type: "rtc.candidate",
          roomId: self._room() || roomId || "",
          candidate: c.candidate || "",
          sdpMid: c.sdpMid != null ? String(c.sdpMid) : "0",
          sdpMLineIndex: isNum(c.sdpMLineIndex) ? c.sdpMLineIndex : 0,
          candidateType: parseCandidateType(c.candidate) || undefined,
        });
      } else {
        self._sendSignal({
          type: "rtc.candidate",
          roomId: self._room() || roomId || "",
          candidate: "",
          sdpMid: "0",
          sdpMLineIndex: 0,
        });
      }
    };
    pc.onconnectionstatechange = function () {
      if (self.pc !== pc) return;
      var st = pc.connectionState;
      self._handlePcState(st, pc);
    };
    pc.oniceconnectionstatechange = function () {
      if (self.pc !== pc) return;
      var st = pc.iceConnectionState;
      if (st === "connected" || st === "completed") self._handlePcState("connected", pc);
      else if (st === "disconnected") self._handlePcState("disconnected", pc);
      else if (st === "failed") self._handlePcState("failed", pc);
      else if (st === "checking") self._handlePcState("checking", pc);
    };
    pc.ondatachannel = function (ev) {
      if (!ev || !ev.channel) return;
      if (self.pc !== pc) return;
      self._wireChannel(ev.channel, self._planeForLabel(ev.channel.label));
    };
  };

  /* v10 YC reassembly (agent-mirroring). Returns the reassembled payload
   * when `bytes` completes a chunked frame, `bytes` itself for non-YC
   * packets, or null while a chunked frame is still incomplete / invalid /
   * expired. Mirrors the agent's reassemble() exactly: EVERY YC packet
   * (including idx 0) is a chunk; non-YC packets pass through untouched. */
  WebRtcP2pClient.prototype._reassemble = function (store, bytes) {
    if (!isYcChunk(bytes)) return bytes;
    var chunkIdx = (bytes[5] << 8) | bytes[6];
    var total = (bytes[2] << 16) | (bytes[3] << 8) | bytes[4];
    var seq = bytes[7];
    if (total <= MEDIA_DIRECT_MAX || total > MAX_ASSEMBLED_LEN) return null;
    var now = this._now();
    store.forEach(function (a, k) { if (now - a.createdAt >= ASSEMBLY_TTL_MS) store.delete(k); });
    var key = seq + ":" + total;
    var assembly = store.get(key);
    if (!assembly) {
      if (store.size >= MAX_ASSEMBLIES) {
        var oldestKey = null, oldestAt = Infinity;
        store.forEach(function (a, k) { if (a.createdAt < oldestAt) { oldestAt = a.createdAt; oldestKey = k; } });
        if (oldestKey !== null) store.delete(oldestKey);
      }
      assembly = { total: total, parts: new Map(), createdAt: now };
      store.set(key, assembly);
    }
    assembly.parts.set(chunkIdx, copyU8(bytes, REASSEMBLY_HEADER_LEN, bytes.length - REASSEMBLY_HEADER_LEN));
    var expected = Math.ceil(total / CHUNK_PAYLOAD_MAX);
    if (assembly.parts.size < expected) return null;
    var out = new Uint8Array(total);
    var off = 0;
    for (var i = 0; i < expected; i++) {
      var part = assembly.parts.get(i);
      if (!part) { store.delete(key); return null; }
      out.set(part, off);
      off += part.length;
    }
    store.delete(key);
    return off === total ? out : null;
  };

  /* Split a payload for SCTP sending exactly like the v10 agent: direct
   * when <= 16 KiB, else YC chunks of CHUNK_PAYLOAD_MAX with a cycling
   * u8 frameSeq per chunked frame. */
  WebRtcP2pClient.prototype._sendChunked = function (ch, payload, seqHolder) {
    if (payload.length <= MEDIA_DIRECT_MAX) { ch.send(payload); return; }
    var total = payload.length;
    var seq = seqHolder.value & 0xff;
    seqHolder.value = (seq + 1) & 0xff;
    for (var off = 0, idx = 0; off < total; off += CHUNK_PAYLOAD_MAX, idx++) {
      var sliceLen = Math.min(CHUNK_PAYLOAD_MAX, total - off);
      var wire = new Uint8Array(REASSEMBLY_HEADER_LEN + sliceLen);
      wire[0] = REASSEMBLY_MAGIC_0;
      wire[1] = REASSEMBLY_MAGIC_1;
      wire[2] = (total >> 16) & 0xff;
      wire[3] = (total >> 8) & 0xff;
      wire[4] = total & 0xff;
      wire[5] = (idx >> 8) & 0xff;
      wire[6] = idx & 0xff;
      wire[7] = seq;
      wire.set(payload.subarray(off, off + sliceLen), REASSEMBLY_HEADER_LEN);
      ch.send(wire);
    }
  };

  WebRtcP2pClient.prototype._planeForLabel = function (label) {
    if (label === KEYFRAME_CHANNEL) return "keyframe";
    if (label === MEDIA_CHANNEL || label === "yoyo.media" || label === "media") return "media";
    return "ctrl";
  };

  WebRtcP2pClient.prototype._wireChannel = function (ch, plane) {
    var self = this;
    if (!ch) return;
    var pcAtWire = this.pc;
    var genAtWire = this._pcGen;
    var isStaleChannel = function () {
      return !!(pcAtWire && (self.pc !== pcAtWire || self._pcGen !== genAtWire));
    };
    if (plane === "media") {
      this.mediaChannel = ch;
      this.dataChannels.media = ch;
      try { ch.binaryType = "arraybuffer"; } catch (e) {}
    } else if (plane === "keyframe") {
      this.keyframeChannel = ch;
      this.dataChannels.keyframe = ch;
      try { ch.binaryType = "arraybuffer"; } catch (e) {}
    } else {
      this.ctrlChannel = ch;
      this.dataChannels.ctrl = ch;
      try { ch.binaryType = "arraybuffer"; } catch (e) {}
    }
    ch.onopen = function () {
      if (isStaleChannel()) return;
      self._flushControlQueue();
      self._maybeMarkP2pConnected();
      if (plane === "ctrl" && self._heartbeatEnabled && self._shouldAutoStartStandby()) {
        self.startHeartbeat();
      }
      try {
        self.onState({
          type: "rtc.state",
          roomId: self._room() || "",
          state: self.state,
          activePath: self.activePath,
          p2pActive: self.p2pActive,
          mediaChannelOpen: !!(self.mediaChannel && self.mediaChannel.readyState === "open"),
          ctrlChannelOpen: !!(self.ctrlChannel && self.ctrlChannel.readyState === "open"),
        });
      } catch (e) {}
    };
    ch.onclose = function () {
      if (self._activeChannel() === ch) {
        // Channel loss alone does not flap the mux; ICE/stats drive failover.
      }
    };
    ch.onmessage = function (ev) {
      if (isStaleChannel()) return;
      var data = ev ? ev.data : undefined;
      if (plane === "media" || plane === "keyframe") {
        if (self.usingStandby) return;
        // v10: reassemble YC chunked frames (idx 0 / non-YC pass through
        // untouched); incomplete chunks are held until the set completes.
        var u8 = toU8(data);
        var mstore = plane === "keyframe" ? self._keyframeAssembly : self._mediaAssembly;
        var assembled = u8 ? self._reassemble(mstore, u8) : null;
        if (assembled !== null && assembled !== undefined) {
          try { self.onMedia(assembled, ch.label); } catch (e) {}
          try { self.onMessage(assembled, ch.label); } catch (e) {}
          return;
        }
        if (u8 && isYcChunk(u8)) return; // incomplete chunk: hold, no callback
        try { self.onMedia(data, ch.label); } catch (e) {}
      } else {
        // Intercept internal 20ms heartbeat pings/pongs before app callbacks.
        if (self._handleHeartbeatMessage(data, "primary", ch)) return;
        if (self.usingStandby) return;
        // Ctrl plane: JSON text passes through; YC chunked JSON reassembles.
        var cu8 = toU8(data);
        if (cu8 && isYcChunk(cu8)) {
          var cassette = self._reassemble(self._ctrlAssembly, cu8);
          if (cassette === null || cassette === undefined) return;
          var ctext = null;
          try { ctext = decodeUtf8(cassette); } catch (e) { ctext = null; }
          if (self._isDuplicateControl(ctext)) return;
          try { self.onControl(ctext !== null ? ctext : cassette, ch.label); } catch (e) {}
          try { self.onMessage(ctext !== null ? ctext : cassette, ch.label); } catch (e) {}
          return;
        }
        if (self._isDuplicateControl(data)) return;
        try { self.onControl(data, ch.label); } catch (e) {}
      }
      try { self.onMessage(data, ch.label); } catch (e) {}
    };
  };

  WebRtcP2pClient.prototype._activeMediaChannel = function () {
    return this.usingStandby ? this.standbyMediaChannel : this.mediaChannel;
  };

  WebRtcP2pClient.prototype._activeCtrlChannel = function () {
    return this.usingStandby ? this.standbyCtrlChannel : this.ctrlChannel;
  };

  WebRtcP2pClient.prototype._activeChannel = function () {
    return isP2pPath(this.activePath) ? this._activeCtrlChannel() : null;
  };

  WebRtcP2pClient.prototype._handlePcState = function (st, pc) {
    if (!st || this.destroyed) return;
    if (pc && this.pc !== pc) return; // stale PC generation
    if (st === "connected" || st === "completed") {
      this.state = "connected";
      if (!isP2pPath(this.activePath)) {
        var path = this._lastStats && this._lastStats.activePath && isP2pPath(this._lastStats.activePath)
          ? this._lastStats.activePath : "p2p_direct";
        this.activePath = path;
      }
      this.p2pActive = true;
      this._lossSpikeSamples = 0;
      this._emitState("connected", this.activePath, this._lastSelectedPair);
      this._flushControlQueue();
      this._badge();
    } else if (st === "disconnected") {
      this.state = "degraded";
      this._emitState("degraded", this.activePath, this._lastSelectedPair);
      this._autoFailover("ice_failed");
    } else if (st === "failed" || st === "closed") {
      this.state = st === "closed" ? "disconnected" : "failed";
      this._emitState(this.state, this.activePath, this._lastSelectedPair);
      this._autoFailover("ice_failed");
    } else if (st === "checking" || st === "gathering" || st === "new") {
      this.state = st;
      this._emitState(st, this.activePath, this._lastSelectedPair);
    }
  };

  WebRtcP2pClient.prototype._maybeMarkP2pConnected = function () {
    if (this.pc && this.pc.connectionState === "connected" && !isP2pPath(this.activePath)) {
      this._handlePcState("connected", this.pc);
    }
  };

  /* ------------------------------------------------------- incoming signal */

  WebRtcP2pClient.prototype.handleSignal = function (msg) {
    if (!msg || typeof msg.type !== "string") return false;
    var type = msg.type;
    var isRtc = type.indexOf("rtc.") === 0;
    if (!isRtc) return false;

    var room = this._room();
    if (msg.roomId && room && msg.roomId !== room) return true; // other room: consumed, ignored

    switch (type) {
      case "rtc.ice.config":
        this.applyIceConfig(msg);
        return true;
      case "rtc.turn.credentials":
        this.applyTurnCredentials(msg);
        return true;
      case "rtc.state":
        // Legacy agent report (transport:"p2p") or v9 echo of our own state.
        if (msg.transport !== undefined) {
          var up = msg.transport === "p2p" && (msg.state === "connected" || msg.state === undefined);
          if (up && !isP2pPath(this.activePath)) this.activePath = "p2p_direct";
          if (!up && isP2pPath(this.activePath) && msg.transport === "relay") this.activePath = "ws_relay";
          this.p2pActive = isP2pPath(this.activePath);
          this._badge();
        }
        return true;
      default:
        break;
    }

    if (this.destroyed) return true;
    if (!this.supported) return true; // WS-only fallback: swallow SDP/ICE quietly

    if (type === "rtc.offer") { return this._acceptOffer(msg); }
    if (type === "rtc.answer") { return this._acceptAnswer(msg); }
    if (type === "rtc.candidate" || type === "rtc.ice") { return this._acceptCandidate(msg); }
    if (type === "rtc.standby.offer") { return this._acceptStandbyOffer(msg); }
    if (type === "rtc.standby.answer") { return this._acceptStandbyAnswer(msg); }
    if (type === "rtc.standby.candidate") { return this._acceptStandbyCandidate(msg); }
    return false;
  };

  WebRtcP2pClient.prototype._acceptStandbyOffer = function (msg) {
    if (!msg || !msg.sdp) return true;
    if (!this.standbyPc) {
      var spc = null;
      try { spc = this._createPC(this.buildRtcConfig("relay")); } catch (e) { spc = null; }
      if (!spc) return true;
      this.standbyPc = spc;
      this._standbyPcGen += 1;
      this._standbyRemoteDescriptionSet = false;
      this._wireStandbyPc(spc, this._standbyPcGen, msg.roomId || this._room());
    }
    var self = this;
    var spc2 = this.standbyPc;
    var sgen = this._standbyPcGen;
    Promise.resolve()
      .then(function () {
        if (self.destroyed || self.standbyPc !== spc2 || self._standbyPcGen !== sgen) return undefined;
        return spc2.setRemoteDescription(self._descFrom(msg, "offer") || { type: "offer", sdp: String(msg.sdp) });
      })
      .then(function () {
        if (self.destroyed || self.standbyPc !== spc2 || self._standbyPcGen !== sgen) return undefined;
        self._standbyRemoteDescriptionSet = true;
        return self._flushStandbyCandidates(spc2, sgen);
      })
      .then(function () {
        if (self.destroyed || self.standbyPc !== spc2 || self._standbyPcGen !== sgen) return undefined;
        return spc2.createAnswer();
      })
      .then(function (ans) {
        if (self.destroyed || self.standbyPc !== spc2 || self._standbyPcGen !== sgen) return undefined;
        return spc2.setLocalDescription(ans);
      })
      .then(function () {
        if (self.destroyed || self.standbyPc !== spc2 || self._standbyPcGen !== sgen) return;
        var desc = spc2.localDescription || null;
        self._sendSignal({
          type: "rtc.standby.answer",
          roomId: msg.roomId !== undefined ? msg.roomId : self._room(),
          sdp: desc && desc.sdp ? desc.sdp : "",
          acceptedTransport: "webrtc_dc",
        });
      })
      .catch(function (err) {
        if (!self.destroyed && self.standbyPc === spc2 && self._standbyPcGen === sgen) {
          warnStale("rtc.standby.offer handling failed", sgen, err);
        }
      });
    return true;
  };

  WebRtcP2pClient.prototype._acceptStandbyAnswer = function (msg) {
    if (!msg || !msg.sdp || !this.standbyPc) return true;
    var self = this;
    var spc = this.standbyPc;
    var sgen = this._standbyPcGen;
    Promise.resolve()
      .then(function () {
        if (self.destroyed || self.standbyPc !== spc || self._standbyPcGen !== sgen) return undefined;
        return spc.setRemoteDescription(self._descFrom(msg, "answer") || { type: "answer", sdp: String(msg.sdp) });
      })
      .then(function () {
        if (self.destroyed || self.standbyPc !== spc || self._standbyPcGen !== sgen) return undefined;
        self._standbyRemoteDescriptionSet = true;
        return self._flushStandbyCandidates(spc, sgen);
      })
      .catch(function (err) {
        if (!self.destroyed && self.standbyPc === spc && self._standbyPcGen === sgen) {
          warnStale("rtc.standby.answer rejected", sgen, err);
        }
      });
    return true;
  };

  WebRtcP2pClient.prototype._acceptStandbyCandidate = function (msg) {
    if (!msg) return true;
    var raw = msg.candidate;
    var candStr = typeof raw === "string" ? raw : raw && typeof raw.candidate === "string" ? raw.candidate : null;
    if (candStr === null) return true;
    var cand = {
      candidate: candStr,
      sdpMid: msg.sdpMid != null ? String(msg.sdpMid) : raw && raw.sdpMid != null ? String(raw.sdpMid) : null,
      sdpMLineIndex: isNum(msg.sdpMLineIndex) ? msg.sdpMLineIndex : raw && isNum(raw.sdpMLineIndex) ? raw.sdpMLineIndex : null,
    };
    if (this.standbyPc && (this._standbyRemoteDescriptionSet || this.standbyPc.remoteDescription)) {
      try { Promise.resolve(this.standbyPc.addIceCandidate(cand)).catch(function () {}); } catch (e) {}
    } else {
      this._standbyPendingCandidates.push(cand);
    }
    return true;
  };

  WebRtcP2pClient.prototype._flushStandbyCandidates = function (spc, sgen) {
    var self = this;
    var queued = this._standbyPendingCandidates;
    this._standbyPendingCandidates = [];
    var chain = Promise.resolve();
    queued.forEach(function (cand) {
      chain = chain.then(function () {
        if (self.destroyed || self.standbyPc !== spc || self._standbyPcGen !== sgen) return undefined;
        try { return Promise.resolve(spc.addIceCandidate(cand)).catch(function () {}); } catch (e) { return undefined; }
      });
    });
    return chain;
  };

  WebRtcP2pClient.prototype._ensurePc = function (roomId) {
    if (this.pc) return this.pc;
    var pc = null;
    try { pc = this._createPC(this.buildRtcConfig()); } catch (e) { pc = null; }
    if (!pc) { this.supported = false; return null; }
    this.pc = pc;
    this._pc = pc;
    this._pcGen += 1;
    this._pcRoomId = roomId || this._room() || null;
    this._offerSdp = null;
    this._remoteDescriptionSet = false;
    this._wirePc(pc, roomId || this._room());
    if (this._statsPollingEnabled) this.startStatsPolling();
    return pc;
  };

  WebRtcP2pClient.prototype._descFrom = function (msg, type) {
    if (!msg) return null;
    if (typeof msg.sdp === "string") return { type: type, sdp: msg.sdp };
    if (msg.sdp && typeof msg.sdp === "object") return msg.sdp;
    return null;
  };

  WebRtcP2pClient.prototype._acceptOffer = function (msg) {
    if (!msg || !msg.sdp) return true;
    var pc = this._ensurePc(msg.roomId);
    if (!pc) return true;
    var self = this;
    var gen = this._pcGen;
    Promise.resolve()
      .then(function () {
        if (!self._isCurrentGen(pc, gen)) return undefined;
        return pc.setRemoteDescription(self._descFrom(msg, "offer") || { type: "offer", sdp: String(msg.sdp) });
      })
      .then(function () {
        if (!self._isCurrentGen(pc, gen)) return undefined;
        self._remoteDescriptionSet = true;
        return self._flushCandidates(pc, gen);
      })
      .then(function () {
        if (!self._isCurrentGen(pc, gen)) return undefined;
        return pc.createAnswer();
      })
      .then(function (ans) {
        if (!self._isCurrentGen(pc, gen)) return undefined;
        return pc.setLocalDescription(ans);
      })
      .then(function () {
        if (!self._isCurrentGen(pc, gen)) return;
        var desc = pc.localDescription || null;
        self._sendSignal({
          type: "rtc.answer",
          roomId: msg.roomId !== undefined ? msg.roomId : self._room(),
          sdp: desc && desc.sdp ? desc.sdp : "",
          acceptedTransport: "webrtc_dc",
        });
      })
      .catch(function (err) {
        if (self._isCurrentGen(pc, gen)) warnStale("rtc.offer handling failed", gen, err);
      });
    return true;
  };

  WebRtcP2pClient.prototype._acceptAnswer = function (msg) {
    if (!msg || !msg.sdp || !this.pc) return true;
    var self = this;
    var pc = this.pc;
    var gen = this._pcGen;
    // Wrong-generation / wrong-state answers must never be misapplied:
    // in a real browser the local side of an outstanding offer is
    // "have-local-offer"; anything else means this answer does not
    // belong to the current PC (e.g. it answered a torn-down offer).
    // Mocks without signalingState skip the check. Log, do not apply.
    var sig = pc.signalingState;
    if (typeof sig === "string" && sig !== "have-local-offer") {
      warnStale("rtc.answer for pcGen with signalingState=" + sig + " not applied", gen, null);
      return true;
    }
    Promise.resolve()
      .then(function () {
        if (!self._isCurrentGen(pc, gen)) return undefined;
        return pc.setRemoteDescription(self._descFrom(msg, "answer") || { type: "answer", sdp: String(msg.sdp) });
      })
      .then(function () {
        if (!self._isCurrentGen(pc, gen)) return undefined;
        self._remoteDescriptionSet = true;
        return self._flushCandidates(pc, gen);
      })
      .catch(function (err) {
        if (self._isCurrentGen(pc, gen)) warnStale("rtc.answer rejected (SDP mismatch?)", gen, err);
      });
    return true;
  };

  WebRtcP2pClient.prototype._acceptCandidate = function (msg) {
    if (!msg) return true;
    // Accept either the v9 wire shape (candidate string) or a raw
    // RTCIceCandidate-shaped object ({candidate, sdpMid, sdpMLineIndex}).
    var raw = msg.candidate;
    var candStr = typeof raw === "string" ? raw : raw && typeof raw.candidate === "string" ? raw.candidate : null;
    if (candStr === null) return true;
    var cand = {
      candidate: candStr,
      sdpMid: msg.sdpMid != null ? String(msg.sdpMid) : raw && raw.sdpMid != null ? String(raw.sdpMid) : null,
      sdpMLineIndex: isNum(msg.sdpMLineIndex) ? msg.sdpMLineIndex : raw && isNum(raw.sdpMLineIndex) ? raw.sdpMLineIndex : null,
    };
    if (this.pc && (this._remoteDescriptionSet || this.pc.remoteDescription)) {
      this._addIceCandidate(cand, this.pc, this._pcGen);
    } else {
      // Early candidate: browsers reject addIceCandidate before a remote
      // description exists, so buffer and flush in arrival order.
      this._pendingCandidates.push(cand);
    }
    return true;
  };

  WebRtcP2pClient.prototype._flushCandidates = function (pc, gen) {
    var self = this;
    var targetPc = pc || this.pc;
    var targetGen = gen === undefined ? this._pcGen : gen;
    var queued = this._pendingCandidates;
    this._pendingCandidates = [];
    var chain = Promise.resolve();
    queued.forEach(function (cand) {
      chain = chain.then(function () { return self._addIceCandidate(cand, targetPc, targetGen); });
    });
    return chain;
  };

  WebRtcP2pClient.prototype._addIceCandidate = function (cand, pc, gen) {
    var target = pc || this.pc;
    if (!target) return Promise.resolve();
    if (!this._isCurrentGen(target, gen === undefined ? this._pcGen : gen)) return Promise.resolve();
    try {
      return Promise.resolve(target.addIceCandidate(cand)).catch(function () {});
    } catch (e) {
      return Promise.resolve();
    }
  };

  WebRtcP2pClient.prototype.getPendingCandidateCount = function () {
    return this._pendingCandidates.length;
  };

  /* Exposed for hosts that drive signaling themselves instead of handleSignal. */
  WebRtcP2pClient.prototype.setRemoteDescription = function (desc) {
    var self = this;
    var pc = this.pc;
    var gen = this._pcGen;
    if (!pc || !desc) return Promise.resolve();
    return Promise.resolve(pc.setRemoteDescription(desc)).then(function () {
      if (!self._isCurrentGen(pc, gen)) return undefined;
      self._remoteDescriptionSet = true;
      return self._flushCandidates(pc, gen);
    }).catch(function (err) {
      if (self._isCurrentGen(pc, gen)) warnStale("setRemoteDescription rejected", gen, err);
    });
  };

  WebRtcP2pClient.prototype.restartIce = function () {
    if (this.pc && typeof this.pc.restartIce === "function") {
      try { this.pc.restartIce(); return true; } catch (e) { return false; }
    }
    return false;
  };

  /* ----------------------------------------------------------------- stats */

  WebRtcP2pClient.prototype.startStatsPolling = function (intervalMs) {
    if (this._statsTimer !== null) return true;
    var self = this;
    var ms = numOr(intervalMs, this.statsIntervalMs);
    this._statsTimer = this._setInterval(function () {
      self.pollStats().catch(function () {});
    }, ms);
    if (this._statsTimer && typeof this._statsTimer.unref === "function") this._statsTimer.unref();
    return true;
  };

  WebRtcP2pClient.prototype.stopStatsPolling = function () {
    if (this._statsTimer !== null) {
      try { this._clearInterval(this._statsTimer); } catch (e) {}
      this._statsTimer = null;
    }
  };

  function reportEntries(report) {
    var out = [];
    if (!report) return out;
    if (typeof report.forEach === "function") {
      report.forEach(function (value, key) {
        if (value && typeof value === "object") {
          var e = {};
          for (var k in value) if (Object.prototype.hasOwnProperty.call(value, k)) e[k] = value[k];
          if (!e.id && typeof key === "string") e.id = key;
          out.push(e);
        }
      });
      return out;
    }
    if (Array.isArray(report)) return report.slice();
    if (typeof report === "object") {
      for (var k2 in report) {
        if (Object.prototype.hasOwnProperty.call(report, k2) && report[k2] && typeof report[k2] === "object") {
          var e2 = {};
          var src = report[k2];
          for (var k3 in src) if (Object.prototype.hasOwnProperty.call(src, k3)) e2[k3] = src[k3];
          if (!e2.id) e2.id = k2;
          out.push(e2);
        }
      }
    }
    return out;
  }

  function secondsToMs(v, msField) {
    if (isNum(msField)) return msField;
    if (isNum(v)) return v * 1000;
    return 0;
  }

  /* Pure-ish stats extraction, exported for testing via pollStats. */
  WebRtcP2pClient.prototype.extractStats = function (report, timestamp) {
    var entries = reportEntries(report);
    var byId = {};
    var pair = null;
    var inbound = null;
    var remoteInbound = null;
    var i, e;
    for (i = 0; i < entries.length; i++) {
      e = entries[i];
      if (e.id) byId[e.id] = e;
    }
    for (i = 0; i < entries.length; i++) {
      e = entries[i];
      if (e.type === "candidate-pair") {
        var selected = e.selected === true || e.nominated === true || e.state === "succeeded";
        if (!pair || selected) pair = e;
        if (selected) break;
      }
    }
    for (i = 0; i < entries.length; i++) {
      e = entries[i];
      if (e.type === "remote-inbound-rtp" && !remoteInbound) remoteInbound = e;
      if (e.type === "inbound-rtp" && !inbound) inbound = e;
    }

    var local = pair && pair.localCandidateId ? byId[pair.localCandidateId] : null;
    var remote = pair && pair.remoteCandidateId ? byId[pair.remoteCandidateId] : null;
    if (!local) {
      for (i = 0; i < entries.length; i++) if (entries[i].type === "local-candidate") { local = entries[i]; break; }
    }
    if (!remote) {
      for (i = 0; i < entries.length; i++) if (entries[i].type === "remote-candidate") { remote = entries[i]; break; }
    }

    var localType = local ? normalizeCandidateType(local.candidateType, local.candidate) : "host";
    var remoteType = remote ? normalizeCandidateType(remote.candidateType, remote.candidate) : "host";
    var protocol = (pair && pair.protocol) || (local && local.protocol) || "udp";

    var rttMs = 0;
    if (pair) {
      if (isNum(pair.rttMs)) rttMs = pair.rttMs;
      else if (isNum(pair.currentRoundTripTime)) rttMs = pair.currentRoundTripTime * 1000;
      else if (isNum(pair.roundTripTime)) rttMs = pair.roundTripTime * 1000;
    }

    var jitterMs = 0;
    var jitterSrc = pair && isNum(pair.jitterMs) ? pair : pair && isNum(pair.jitter) ? pair
      : remoteInbound && isNum(remoteInbound.jitterMs) ? remoteInbound
      : remoteInbound && isNum(remoteInbound.jitter) ? remoteInbound
      : inbound && isNum(inbound.jitterMs) ? inbound
      : inbound && isNum(inbound.jitter) ? inbound : null;
    if (jitterSrc) jitterMs = secondsToMs(isNum(jitterSrc.jitter) ? jitterSrc.jitter : undefined, jitterSrc.jitterMs);

    var packetsLost = 0;
    if (pair && isNum(pair.packetsLost)) packetsLost = pair.packetsLost;
    else if (inbound && isNum(inbound.packetsLost)) packetsLost = inbound.packetsLost;
    else if (remoteInbound && isNum(remoteInbound.packetsLost)) packetsLost = remoteInbound.packetsLost;
    packetsLost = Math.round(packetsLost);

    var lossPct = 0;
    function lossFrom(lost, received) {
      if (!isNum(lost) || !isNum(received)) return null;
      var total = lost + received;
      return total > 0 ? clamp((lost / total) * 100, 0, 100) : 0;
    }
    if (pair && isNum(pair.lossPct)) lossPct = pair.lossPct;
    else if (pair) {
      var lp = lossFrom(pair.packetsLost, pair.packetsReceived);
      if (lp === null && isNum(pair.packetsSent)) lp = lossFrom(pair.packetsLost, pair.packetsSent - (pair.packetsLost || 0));
      lossPct = lp === null ? 0 : lp;
      if (lossPct === 0 && inbound) {
        var li = lossFrom(inbound.packetsLost, inbound.packetsReceived);
        if (li !== null) lossPct = li;
      }
    } else if (inbound) {
      var li2 = lossFrom(inbound.packetsLost, inbound.packetsReceived);
      lossPct = li2 === null ? 0 : li2;
    }

    var bytesSent = 0, bytesReceived = 0;
    if (pair && (isNum(pair.bytesSent) || isNum(pair.bytesReceived))) {
      bytesSent = numOr(pair.bytesSent, 0);
      bytesReceived = numOr(pair.bytesReceived, 0);
    } else {
      for (i = 0; i < entries.length; i++) {
        e = entries[i];
        if (e.type === "data-channel" || e.type === "outbound-rtp") bytesSent += numOr(e.bytesSent, 0);
        if (e.type === "data-channel" || e.type === "inbound-rtp") bytesReceived += numOr(e.bytesReceived, 0);
      }
    }

    var bitrateKbps = 0;
    if (pair && isNum(pair.availableOutgoingBitrate)) {
      bitrateKbps = pair.availableOutgoingBitrate / 1000;
    } else if (pair && isNum(pair.availableIncomingBitrate) && isNum(pair.availableOutgoingBitrate)) {
      bitrateKbps = pair.availableOutgoingBitrate / 1000;
    }
    if (bitrateKbps === 0 && this._lastStatsSample) {
      var dtSec = (timestamp - this._lastStatsSample.timestamp) / 1000;
      if (dtSec > 0) {
        var dBytes = Math.max(0, bytesSent - this._lastStatsSample.bytesSent) +
          Math.max(0, bytesReceived - this._lastStatsSample.bytesReceived);
        bitrateKbps = (dBytes * 8) / dtSec / 1000;
      }
    }

    var hasPair = !!pair;
    var activePath = hasPair ? classifyActivePath(localType, remoteType) : "ws_relay";
    var selectedPair = hasPair ? {
      localType: localType,
      remoteType: remoteType,
      protocol: String(protocol),
      rttMs: Math.round(rttMs * 100) / 100,
    } : null;

    return {
      v: 1,
      type: "rtc.stats",
      roomId: this._room(),
      rttMs: Math.round(rttMs * 100) / 100,
      jitterMs: Math.round(jitterMs * 100) / 100,
      lossPct: Math.round(clamp(lossPct, 0, 100) * 100) / 100,
      bitrateKbps: Math.round(bitrateKbps * 100) / 100,
      bytesSent: Math.round(bytesSent),
      bytesReceived: Math.round(bytesReceived),
      packetsLost: packetsLost,
      candidateType: localType,
      activePath: activePath,
      timestamp: timestamp,
      selectedPair: selectedPair,
      _hasPair: hasPair,
    };
  };

  WebRtcP2pClient.prototype.pollStats = function () {
    var self = this;
    if (!this.pc || typeof this.pc.getStats !== "function") {
      return Promise.resolve(null);
    }
    var timestamp = this._now();
    var pcAtPoll = this.pc;
    var genAtPoll = this._pcGen;
    var reportPromise;
    try { reportPromise = this.pc.getStats(); } catch (e) { return Promise.resolve(null); }
    return Promise.resolve(reportPromise).then(function (report) {
      if (!self._isCurrentGen(pcAtPoll, genAtPoll)) return null; // stale PC generation
      var stats = self.extractStats(report, self._now());
      var hasPair = stats._hasPair;
      var selectedPair = stats.selectedPair;
      delete stats.selectedPair;
      delete stats._hasPair;
      self._lastStatsSample = { bytesSent: stats.bytesSent, bytesReceived: stats.bytesReceived, timestamp: stats.timestamp };
      self._lastStats = stats;
      self._lastSelectedPair = selectedPair;

      if (hasPair) {
        var prevPath = self.activePath;
        self.activePath = stats.activePath;
        self.p2pActive = true;
        var pairChanged = prevPath !== stats.activePath;
        if (pairChanged || self.state === "connected" || self.state === "completed") {
          self._emitState(self.state === "connected" || self.state === "completed" ? "connected" : self.state, self.activePath, selectedPair);
        }
      } else if (isP2pPath(self.activePath) && self.pc.connectionState === "disconnected") {
        // handled by connection-state handler
      }

      self._sendSignal(stats);
      try { self.onStats(stats); } catch (e) {}

      // Two-level auto-failover (force level): hard loss / RTT thresholds
      // flip to the warm WS standby immediately; the flap guard decides
      // whether the flip is allowed right now.
      if (self.autoFailover && isP2pPath(stats.activePath) && isP2pPath(self.activePath)) {
        if (stats.lossPct >= self.lossThresholdPct) {
          self._lossSpikeSamples += 1;
          self._autoFailover("loss_spike");
        } else if (stats.rttMs >= self.rttThresholdMs && stats.rttMs > 0) {
          self._autoFailover("rtt_spike");
        } else {
          self._lossSpikeSamples = 0;
        }
      }
      return stats;
    }).catch(function () { return null; });
  };

  WebRtcP2pClient.prototype.sampleStats = function () { return this.pollStats(); };
  WebRtcP2pClient.prototype.getStats = function () { return this.pollStats(); };
  WebRtcP2pClient.prototype.getLastStats = function () { return this._lastStats; };

  WebRtcP2pClient.prototype.classifyActivePath = function (l, r) { return classifyActivePath(l, r); };

  /* --------------------------------------------------------------- failover */

  WebRtcP2pClient.prototype._flapGuardAllows = function (now) {
    var cutoff = now - this.switchWindowMs;
    var recent = [];
    for (var i = 0; i < this.switchTimestamps.length; i++) {
      if (this.switchTimestamps[i] > cutoff) recent.push(this.switchTimestamps[i]);
    }
    this.switchTimestamps = recent;
    if (recent.length >= this.maxSwitchesPerWindow) {
      this.flapLatched = true;
      return false;
    }
    this.flapLatched = false;
    if (recent.length > 0 && this.lastSwitchAt > 0 && now - this.lastSwitchAt < this.flapCooldownMs) return false;
    return true;
  };

  WebRtcP2pClient.prototype.isFlapGuardActive = function () {
    return !this._flapGuardAllows(this._now());
  };

  WebRtcP2pClient.prototype._autoFailover = function (reason) {
    if (!this.autoFailover) return false;
    if (!isP2pPath(this.activePath)) return false;
    this.counters.attempted_auto_switch_cnt += 1;
    this.counters.attempted_switch_cnt += 1;
    // Prefer pre-connected TURN standby PC over WS relay when primary P2P fails.
    if (!this.usingStandby && this.activePath !== "turn_relay" && this.isStandbyReady()) {
      return this._switchTo("turn_relay", reason, false, true);
    }
    return this._switchTo("ws_relay", reason, false, true);
  };

  /**
   * Make-before-break switch. The target transport must already be warm
   * (pre-connected TURN standby PC, WS socket open, or primary PC connected
   * with channels open) BEFORE the flip; the flip itself is a synchronous
   * pointer swap, so switchoverMs is the local flip cost (budget 50ms) —
   * no renegotiation on the hot path. Queued control messages are flushed
   * onto the new path.
   */
  WebRtcP2pClient.prototype._switchTo = function (toPath, reason, force, isAuto) {
    var fromPath = this.activePath;
    if (fromPath === toPath) return false;

    var now0 = this._now();
    var targetWarm;
    var activateStandby = false;
    if (toPath === "ws_relay") {
      targetWarm = this.isWsRelayWarm();
      this.wsStandbyWarm = targetWarm;
    } else if (toPath === "turn_relay" && this.isStandbyReady()) {
      targetWarm = true;
      activateStandby = true;
    } else {
      targetWarm = !!(this.pc && (this.pc.connectionState === "connected" ||
        (this.ctrlChannel && this.ctrlChannel.readyState === "open")));
    }
    // For an auto failover away from a dead P2P path we still flip to WS
    // even if the socket check races; the queue holds control traffic
    // until the socket is usable. For a switch *to* P2P/TURN a cold PC is useless.
    if (toPath !== "ws_relay" && !targetWarm) return false;

    if (!force && !this._flapGuardAllows(now0)) {
      this.blockedSwitchCount += 1;
      this.counters.blocked_by_flap_guard_cnt += 1;
      return false;
    }

    var makeBeforeBreak = toPath === "ws_relay" ? this.isWsRelayWarm() : targetWarm;

    this.usingStandby = activateStandby;
    this.activePath = toPath;
    this.p2pActive = isP2pPath(toPath);
    this.state = toPath === "ws_relay" ? "relay_fallback" : "connected";
    var switchoverMs = Math.max(0, this._now() - now0);

    if (!isAuto) this.counters.attempted_switch_cnt += 1;
    this.counters.success_switched_cnt += 1;
    if (isAuto) this.counters.success_auto_switched_cnt += 1;
    this.failoverCount += 1;
    this.lastSwitchAt = now0;
    this.switchTimestamps.push(now0);
    if (this.switchTimestamps.length >= this.maxSwitchesPerWindow) {
      this.flapLatched = true;
    }

    var msg = {
      v: 1,
      type: "rtc.failover",
      roomId: this._room(),
      fromPath: fromPath,
      toPath: toPath,
      reason: reason || "manual",
      switchoverMs: Math.round(switchoverMs * 100) / 100,
      makeBeforeBreak: !!makeBeforeBreak,
    };
    this._sendSignal(msg);
    try { this.onFailover(msg); } catch (e) {}
    this._emitState(toPath === "ws_relay" ? "relay_fallback" : "connected", toPath, this._lastSelectedPair);
    this._badge();

    // Flush anything queued while the old path was dying onto the new one.
    this._flushControlQueue();

    // Slow path: try to revive the failed primary PC in the background.
    if ((toPath === "ws_relay" || toPath === "turn_relay") &&
        (reason === "ice_failed" || reason === "loss_spike" || reason === "rtt_spike")) {
      this.restartIce();
    }
    return true;
  };

  WebRtcP2pClient.prototype.switchTo = function (toPath, reason, opts) {
    var force = !!(opts && opts.force);
    return this._switchTo(toPath, reason || "manual", force, false);
  };

  WebRtcP2pClient.prototype.failoverToWsRelay = function (reason) {
    return this._switchTo("ws_relay", reason || "manual", false, false);
  };

  WebRtcP2pClient.prototype.failoverToP2p = function (reason) {
    var target = this._lastStats && isP2pPath(this._lastStats.activePath) ? this._lastStats.activePath : "p2p_direct";
    return this._switchTo(target, reason || "manual", false, false);
  };

  WebRtcP2pClient.prototype.failover = function (reason) { return this.failoverToWsRelay(reason || "manual"); };

  WebRtcP2pClient.prototype.switchTransport = function (toPath, reason, o) { return this.switchTo(toPath, reason, o); };

  WebRtcP2pClient.prototype.getActivePath = function () { return this.activePath; };

  /* ---------------------------------------------------------------- sending */

  WebRtcP2pClient.prototype._sendViaWs = function (data, plane) {
    if (this._wsRelaySend) {
      try { return this._wsRelaySend(data, plane) !== false; } catch (e) { return false; }
    }
    var ws = null;
    try { ws = this.getSocket(); } catch (e) { ws = null; }
    if (!ws || typeof ws.send !== "function") return false;
    if (ws.readyState !== undefined && ws.readyState !== 1) return false;
    try {
      if (typeof data === "string") ws.send(data);
      else if (isBinaryData(data)) ws.send(data);
      else ws.send(JSON.stringify(data));
      this.wsStandbyWarm = true;
      return true;
    } catch (e) { return false; }
  };

  WebRtcP2pClient.prototype._flushControlQueue = function () {
    if (this.pendingControlQueue.length === 0) return 0;
    var flushed = 0;
    while (this.pendingControlQueue.length > 0) {
      var data = this.pendingControlQueue[0];
      var ok = false;
      var ctrlCh = this._activeCtrlChannel();
      if (isP2pPath(this.activePath) && ctrlCh && ctrlCh.readyState === "open") {
        try {
          var wire = typeof data === "string" ? data : JSON.stringify(data);
          var wu8 = encodeUtf8(wire);
          if (wu8.length > MEDIA_DIRECT_MAX) {
            var holder = { value: this._ctrlFrameSeqOut };
            this._sendChunked(ctrlCh, wu8, holder);
            this._ctrlFrameSeqOut = holder.value;
          } else {
            ctrlCh.send(wire);
          }
          ok = true;
        } catch (e) { ok = false; }
      } else if (this.activePath === "ws_relay") {
        ok = this._sendViaWs(data, "ctrl");
      }
      if (!ok) break; // keep remainder queued for the next path-open/failover
      this.pendingControlQueue.shift();
      flushed += 1;
    }
    return flushed;
  };

  /* Control plane: ordered/reliable semantics. If the active path cannot
   * take it right now the message is queued and flushed on channel-open or
   * failover — never silently dropped. Returns true iff handed to a
   * transport immediately. */
  WebRtcP2pClient.prototype.sendControl = function (data) {
    var ctrlCh = this._activeCtrlChannel();
    if (isP2pPath(this.activePath) && ctrlCh && ctrlCh.readyState === "open") {
      try {
        var wire = typeof data === "string" ? data : JSON.stringify(data);
        var wu8 = encodeUtf8(wire);
        if (wu8.length > MEDIA_DIRECT_MAX) {
          var holder = { value: this._ctrlFrameSeqOut };
          this._sendChunked(ctrlCh, wu8, holder);
          this._ctrlFrameSeqOut = holder.value;
        } else {
          ctrlCh.send(wire);
        }
        return true;
      } catch (e) { /* fall through to queue */ }
    } else if (this.activePath === "ws_relay") {
      if (this._sendViaWs(data, "ctrl")) return true;
    }
    this.pendingControlQueue.push(data);
    return false;
  };

  /* Media plane: best-effort. Unordered/unreliable by design, so a frame
   * with no open path is dropped and counted rather than stalling control. */
  WebRtcP2pClient.prototype.sendMedia = function (data) {
    var mediaCh = this._activeMediaChannel();
    if (isP2pPath(this.activePath) && mediaCh && mediaCh.readyState === "open") {
      try {
        var u8 = toU8(data);
        if (u8) {
          var holder = { value: this._mediaFrameSeqOut };
          this._sendChunked(mediaCh, u8, holder);
          this._mediaFrameSeqOut = holder.value;
        } else {
          mediaCh.send(data);
        }
        return true;
      } catch (e) { /* count below */ }
    } else if (this.activePath === "ws_relay") {
      if (this._sendViaWs(data, "media")) return true;
    }
    this.droppedMediaCount += 1;
    return false;
  };

  /* Generic mux send: plane "media" (default for binary) or "ctrl". */
  WebRtcP2pClient.prototype.send = function (data, plane) {
    if (plane === "ctrl" || plane === "control") return this.sendControl(data);
    var isBinary = isBinaryData(data);
    return isBinary ? this.sendMedia(data) : this.sendControl(data);
  };

  /* ----------------------------------------------------------------- state */

  WebRtcP2pClient.prototype._emitState = function (state, activePath, selectedPair) {
    // Keep client.state in lockstep with the emitted state (start()
    // emits "gathering" without a prior assignment; telemetry probes
    // read client.state directly and must not stay stuck at "new").
    if (state) this.state = state;
    var msg = {
      v: 1,
      type: "rtc.state",
      roomId: this._room(),
      state: state,
      activePath: activePath,
    };
    if (selectedPair) msg.selectedPair = selectedPair;
    var key = JSON.stringify([state, activePath, selectedPair ? [selectedPair.localType, selectedPair.remoteType, selectedPair.protocol] : null]);
    var changed = key !== this._lastStateKey;
    this._lastStateKey = key;
    if (!changed) {
      try { this.onState(msg); } catch (e) {}
      return msg;
    }
    this._sendSignal(msg);
    try { this.onState(msg); } catch (e) {}
    return msg;
  };

  WebRtcP2pClient.prototype._badge = function () {
    try {
      this.onBadge({
        transport: isP2pPath(this.activePath) ? "p2p" : "relay",
        activePath: this.activePath,
        state: this.state,
      });
    } catch (e) {}
  };

  WebRtcP2pClient.prototype.closeStandbyPcOnly = function () {
    try { if (this.standbyMediaChannel) this.standbyMediaChannel.close(); } catch (e) {}
    try { if (this.standbyCtrlChannel) this.standbyCtrlChannel.close(); } catch (e) {}
    try { if (this.standbyKeyframeChannel) this.standbyKeyframeChannel.close(); } catch (e) {}
    try { if (this.standbyPc) this.standbyPc.close(); } catch (e) {}
    this.standbyPc = null;
    this._standbyPcGen += 1;
    this.standbyMediaChannel = null;
    this.standbyCtrlChannel = null;
    this.standbyKeyframeChannel = null;
    this.standbyState = "idle";
    this.standbyReady = false;
    this.usingStandby = false;
    this._standbyRemoteDescriptionSet = false;
    this._standbyPendingCandidates = [];
    if (this._standbyMediaAssembly) this._standbyMediaAssembly.clear();
    if (this._standbyKeyframeAssembly) this._standbyKeyframeAssembly.clear();
    if (this._standbyCtrlAssembly) this._standbyCtrlAssembly.clear();
  };

  WebRtcP2pClient.prototype.closePcOnly = function () {
    this.stopStatsPolling();
    this.stopHeartbeat();
    this.closeStandbyPcOnly();
    try { if (this.mediaChannel) this.mediaChannel.close(); } catch (e) {}
    try { if (this.ctrlChannel) this.ctrlChannel.close(); } catch (e) {}
    try { if (this.keyframeChannel) this.keyframeChannel.close(); } catch (e) {}
    try { if (this.pc) this.pc.close(); } catch (e) {}
    this.pc = null;
    // Invalidate any in-flight async callbacks from the torn-down PC:
    // `_pcGen` only ever increases, never resets to a reusable value.
    this._pc = null;
    this._pcGen += 1;
    this._pcRoomId = null;
    this._offerSdp = null;
    this.mediaChannel = null;
    this.ctrlChannel = null;
    this.keyframeChannel = null;
    this.dataChannels.media = null;
    this.dataChannels.ctrl = null;
    this.dataChannels.keyframe = null;
    this._remoteDescriptionSet = false;
    this._pendingCandidates = [];
    if (this._mediaAssembly) this._mediaAssembly.clear();
    if (this._keyframeAssembly) this._keyframeAssembly.clear();
    if (this._ctrlAssembly) this._ctrlAssembly.clear();
  };

  WebRtcP2pClient.prototype.close = function () {
    this.closePcOnly();
    this.activePath = "ws_relay";
    this.p2pActive = false;
    this.state = "disconnected";
    this._badge();
  };

  WebRtcP2pClient.prototype.destroy = function () {
    this.destroyed = true;
    this.close();
  };

  var api = {
    WebRtcP2pClient: WebRtcP2pClient,
    RtcTransportV9: WebRtcP2pClient,
    MEDIA_DIRECT_MAX: MEDIA_DIRECT_MAX,
    CHUNK_WIRE_MAX: CHUNK_WIRE_MAX,
    REASSEMBLY_HEADER_LEN: REASSEMBLY_HEADER_LEN,
    CHUNK_PAYLOAD_MAX: CHUNK_PAYLOAD_MAX,
    MAX_ASSEMBLED_LEN: MAX_ASSEMBLED_LEN,
    ASSEMBLY_TTL_MS: ASSEMBLY_TTL_MS,
    MAX_ASSEMBLIES: MAX_ASSEMBLIES,
    isYcChunk: isYcChunk,
    toU8: toU8,
    encodeUtf8: encodeUtf8,
    decodeUtf8: decodeUtf8,
    classifyActivePath: classifyActivePath,
    isLiveP2pState: isLiveP2pState,
    parseCandidateType: parseCandidateType,
    normalizeCandidateType: normalizeCandidateType,
    isP2pPath: isP2pPath,
    MEDIA_CHANNEL: MEDIA_CHANNEL,
    CTRL_CHANNEL: CTRL_CHANNEL,
    KEYFRAME_CHANNEL: KEYFRAME_CHANNEL,
    KEYFRAME_MAX_RETRANSMITS: KEYFRAME_MAX_RETRANSMITS,
    DEFAULT_STATS_INTERVAL_MS: DEFAULT_STATS_INTERVAL_MS,
    DEFAULT_HEARTBEAT_INTERVAL_MS: DEFAULT_HEARTBEAT_INTERVAL_MS,
    DEFAULT_HEARTBEAT_TIMEOUT_MS: DEFAULT_HEARTBEAT_TIMEOUT_MS,
    DEFAULT_LOSS_THRESHOLD_PCT: DEFAULT_LOSS_THRESHOLD_PCT,
    DEFAULT_RTT_THRESHOLD_MS: DEFAULT_RTT_THRESHOLD_MS,
    DEFAULT_FLAP_COOLDOWN_MS: DEFAULT_FLAP_COOLDOWN_MS,
    DEFAULT_MAX_SWITCHES_PER_WINDOW: DEFAULT_MAX_SWITCHES_PER_WINDOW,
    FAILOVER_BUDGET_MS: FAILOVER_BUDGET_MS,
  };
  return api;
});
