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

  var DEFAULT_STATS_INTERVAL_MS = 500;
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

  function isBinaryData(data) {
    if (!data || typeof data !== "object") return false;
    if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(data)) return true;
    if (typeof ArrayBuffer !== "undefined" && data instanceof ArrayBuffer) return true;
    // Cross-realm ArrayBuffer (e.g. vm contexts in tests) duck-type check.
    return typeof data.byteLength === "number" && "buffer" in data;
  }

  function WebRtcP2pClient(opts) {
    opts = opts || {};
    this._now = typeof opts.now === "function" ? opts.now : nowDefault;
    this._setInterval = opts.setInterval || setInterval;
    this._clearInterval = opts.clearInterval || clearInterval;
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
    this.mediaChannel = null;
    this.ctrlChannel = null;
    this.dataChannels = { media: null, ctrl: null };
    this.channels = this.dataChannels;

    this.activePath = "ws_relay";
    this.p2pActive = false;
    this.state = "new";
    this.destroyed = false;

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

  WebRtcP2pClient.prototype.start = function (roomId) {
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
    this._remoteDescriptionSet = false;
    this._wirePc(pc, this._room());

    // Offerer side creates both channels before the offer: media is
    // unordered/unreliable, control ordered/reliable.
    try {
      this.mediaChannel = pc.createDataChannel(MEDIA_CHANNEL, { ordered: false, maxRetransmits: 0 });
    } catch (e) { this.mediaChannel = null; }
    try {
      this.ctrlChannel = pc.createDataChannel(CTRL_CHANNEL, { ordered: true });
    } catch (e) { this.ctrlChannel = null; }
    this.dataChannels.media = this.mediaChannel;
    this.dataChannels.ctrl = this.ctrlChannel;
    if (this.mediaChannel) this._wireChannel(this.mediaChannel, "media");
    if (this.ctrlChannel) this._wireChannel(this.ctrlChannel, "ctrl");

    var started = false;
    var offerPromise = null;
    try { offerPromise = pc.createOffer(); } catch (e) { offerPromise = null; }
    Promise.resolve(offerPromise)
      .then(function (offer) { return pc.setLocalDescription(offer); })
      .then(function () {
        if (self.pc !== pc || self.destroyed) return;
        var desc = pc.localDescription || null;
        var sdp = desc && desc.sdp ? desc.sdp : null;
        if (!sdp && arguments.length === 0) { /* mock may resolve without body */ }
        self._sendSignal({
          type: "rtc.offer",
          roomId: self._room(),
          sdp: sdp || "",
          transportPref: "webrtc_dc",
          mediaUnordered: true,
        });
        started = true;
      })
      .catch(function () {});

    this._emitState("gathering", this.activePath, null);
    if (this._statsPollingEnabled) this.startStatsPolling();
    this._badge();
    // createOffer is async; callers needing completion use the signal.
    return started || true;
  };

  // Alias matching the older transport's vocabulary.
  WebRtcP2pClient.prototype.connect = function (roomId) { return this.start(roomId); };

  WebRtcP2pClient.prototype._wirePc = function (pc, roomId) {
    var self = this;
    pc.onicecandidate = function (e) {
      if (!e) return;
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
      var st = pc.connectionState;
      self._handlePcState(st);
    };
    pc.oniceconnectionstatechange = function () {
      var st = pc.iceConnectionState;
      if (st === "connected" || st === "completed") self._handlePcState("connected");
      else if (st === "disconnected") self._handlePcState("disconnected");
      else if (st === "failed") self._handlePcState("failed");
      else if (st === "checking") self._handlePcState("checking");
    };
    pc.ondatachannel = function (ev) {
      if (!ev || !ev.channel) return;
      self._wireChannel(ev.channel, self._planeForLabel(ev.channel.label));
    };
  };

  WebRtcP2pClient.prototype._planeForLabel = function (label) {
    if (label === MEDIA_CHANNEL || label === "yoyo.media" || label === "media") return "media";
    return "ctrl";
  };

  WebRtcP2pClient.prototype._wireChannel = function (ch, plane) {
    var self = this;
    if (!ch) return;
    if (plane === "media") {
      this.mediaChannel = ch;
      this.dataChannels.media = ch;
      try { ch.binaryType = "arraybuffer"; } catch (e) {}
    } else {
      this.ctrlChannel = ch;
      this.dataChannels.ctrl = ch;
    }
    ch.onopen = function () {
      self._flushControlQueue();
      self._maybeMarkP2pConnected();
    };
    ch.onclose = function () {
      if (self._activeChannel() === ch) {
        // Channel loss alone does not flap the mux; ICE/stats drive failover.
      }
    };
    ch.onmessage = function (ev) {
      var data = ev ? ev.data : undefined;
      if (plane === "media") {
        try { self.onMedia(data, ch.label); } catch (e) {}
      } else {
        try { self.onControl(data, ch.label); } catch (e) {}
      }
      try { self.onMessage(data, ch.label); } catch (e) {}
    };
  };

  WebRtcP2pClient.prototype._activeChannel = function () {
    return isP2pPath(this.activePath) ? this.ctrlChannel : null;
  };

  WebRtcP2pClient.prototype._handlePcState = function (st) {
    if (!st || this.destroyed) return;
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
      this._handlePcState("connected");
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
    return false;
  };

  WebRtcP2pClient.prototype._ensurePc = function (roomId) {
    if (this.pc) return this.pc;
    var pc = null;
    try { pc = this._createPC(this.buildRtcConfig()); } catch (e) { pc = null; }
    if (!pc) { this.supported = false; return null; }
    this.pc = pc;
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
    Promise.resolve()
      .then(function () { return pc.setRemoteDescription(self._descFrom(msg, "offer") || { type: "offer", sdp: String(msg.sdp) }); })
      .then(function () {
        self._remoteDescriptionSet = true;
        return self._flushCandidates();
      })
      .then(function () { return pc.createAnswer(); })
      .then(function (ans) { return pc.setLocalDescription(ans); })
      .then(function () {
        if (self.pc !== pc) return;
        var desc = pc.localDescription || null;
        self._sendSignal({
          type: "rtc.answer",
          roomId: msg.roomId !== undefined ? msg.roomId : self._room(),
          sdp: desc && desc.sdp ? desc.sdp : "",
          acceptedTransport: "webrtc_dc",
        });
      })
      .catch(function () {});
    return true;
  };

  WebRtcP2pClient.prototype._acceptAnswer = function (msg) {
    if (!msg || !msg.sdp || !this.pc) return true;
    var self = this;
    var pc = this.pc;
    Promise.resolve()
      .then(function () { return pc.setRemoteDescription(self._descFrom(msg, "answer") || { type: "answer", sdp: String(msg.sdp) }); })
      .then(function () {
        self._remoteDescriptionSet = true;
        return self._flushCandidates();
      })
      .catch(function () {});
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
      this._addIceCandidate(cand);
    } else {
      // Early candidate: browsers reject addIceCandidate before a remote
      // description exists, so buffer and flush in arrival order.
      this._pendingCandidates.push(cand);
    }
    return true;
  };

  WebRtcP2pClient.prototype._flushCandidates = function () {
    var self = this;
    var queued = this._pendingCandidates;
    this._pendingCandidates = [];
    var chain = Promise.resolve();
    queued.forEach(function (cand) {
      chain = chain.then(function () { return self._addIceCandidate(cand); });
    });
    return chain;
  };

  WebRtcP2pClient.prototype._addIceCandidate = function (cand) {
    if (!this.pc) return Promise.resolve();
    try {
      return Promise.resolve(this.pc.addIceCandidate(cand)).catch(function () {});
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
    if (!pc || !desc) return Promise.resolve();
    return Promise.resolve(pc.setRemoteDescription(desc)).then(function () {
      self._remoteDescriptionSet = true;
      return self._flushCandidates();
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
    var reportPromise;
    try { reportPromise = this.pc.getStats(); } catch (e) { return Promise.resolve(null); }
    return Promise.resolve(reportPromise).then(function (report) {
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
    if (recent.length >= this.maxSwitchesPerWindow) return false;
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
    return this._switchTo("ws_relay", reason, false, true);
  };

  /**
   * Make-before-break switch. The target transport must already be warm
   * (WS socket open, or PC connected with channels open) BEFORE the flip;
   * the flip itself is a synchronous pointer swap, so switchoverMs is the
   * local flip cost (budget 50ms) — no renegotiation on the hot path.
   * Queued control messages are flushed onto the new path.
   */
  WebRtcP2pClient.prototype._switchTo = function (toPath, reason, force, isAuto) {
    var fromPath = this.activePath;
    if (fromPath === toPath) return false;

    var now0 = this._now();
    var targetWarm;
    if (toPath === "ws_relay") {
      targetWarm = this.isWsRelayWarm();
      this.wsStandbyWarm = targetWarm;
    } else {
      targetWarm = !!(this.pc && (this.pc.connectionState === "connected" ||
        (this.ctrlChannel && this.ctrlChannel.readyState === "open")));
    }
    // For an auto failover away from a dead P2P path we still flip to WS
    // even if the socket check races; the queue holds control traffic
    // until the socket is usable. For a switch *to* P2P a cold PC is useless.
    if (toPath !== "ws_relay" && !targetWarm) return false;

    if (!force && !this._flapGuardAllows(now0)) {
      this.blockedSwitchCount += 1;
      this.counters.blocked_by_flap_guard_cnt += 1;
      return false;
    }

    var makeBeforeBreak = toPath === "ws_relay" ? this.isWsRelayWarm() : targetWarm;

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

    // Slow path: try to revive the failed PC in the background.
    if (toPath === "ws_relay" && (reason === "ice_failed" || reason === "loss_spike" || reason === "rtt_spike")) {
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
      if (isP2pPath(this.activePath) && this.ctrlChannel && this.ctrlChannel.readyState === "open") {
        try {
          this.ctrlChannel.send(typeof data === "string" ? data : JSON.stringify(data));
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
    if (isP2pPath(this.activePath) && this.ctrlChannel && this.ctrlChannel.readyState === "open") {
      try {
        this.ctrlChannel.send(typeof data === "string" ? data : JSON.stringify(data));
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
    if (isP2pPath(this.activePath) && this.mediaChannel && this.mediaChannel.readyState === "open") {
      try { this.mediaChannel.send(data); return true; } catch (e) { /* count below */ }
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

  WebRtcP2pClient.prototype.closePcOnly = function () {
    this.stopStatsPolling();
    try { if (this.mediaChannel) this.mediaChannel.close(); } catch (e) {}
    try { if (this.ctrlChannel) this.ctrlChannel.close(); } catch (e) {}
    try { if (this.pc) this.pc.close(); } catch (e) {}
    this.pc = null;
    this.mediaChannel = null;
    this.ctrlChannel = null;
    this.dataChannels.media = null;
    this.dataChannels.ctrl = null;
    this._remoteDescriptionSet = false;
    this._pendingCandidates = [];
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
    classifyActivePath: classifyActivePath,
    parseCandidateType: parseCandidateType,
    normalizeCandidateType: normalizeCandidateType,
    isP2pPath: isP2pPath,
    MEDIA_CHANNEL: MEDIA_CHANNEL,
    CTRL_CHANNEL: CTRL_CHANNEL,
    DEFAULT_STATS_INTERVAL_MS: DEFAULT_STATS_INTERVAL_MS,
    DEFAULT_LOSS_THRESHOLD_PCT: DEFAULT_LOSS_THRESHOLD_PCT,
    DEFAULT_RTT_THRESHOLD_MS: DEFAULT_RTT_THRESHOLD_MS,
    DEFAULT_FLAP_COOLDOWN_MS: DEFAULT_FLAP_COOLDOWN_MS,
    DEFAULT_MAX_SWITCHES_PER_WINDOW: DEFAULT_MAX_SWITCHES_PER_WINDOW,
    FAILOVER_BUDGET_MS: FAILOVER_BUDGET_MS,
  };
  return api;
});
