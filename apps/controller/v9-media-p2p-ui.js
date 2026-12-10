/* YoYoRemote controller — v9 Zero-Build Pro Media, WebRTC P2P/ICE &
 * Glass-to-Glass Telemetry HUD + Native Host Health Panel.
 *
 * Zero bundler, UMD house pattern (classic <script> safe):
 *   window.YoYoMediaP2pV9 + CJS module.exports (also .default/named props).
 *
 * Exposes:
 *   - MediaP2pHudV9   the 4-card HUD widget:
 *       1. Live Path & NAT badge (Direct P2P / STUN P2P / TURN Relay /
 *          WS Relay, NAT type, selected candidate pair, failover count)
 *          + manual Force Relay / Retry P2P emitting rtc.failover.
 *       2. GPU HW Codec & HDR hot-switcher (probed encoders/decoders from
 *          media.hw.report; codec AV1/H.265/H.264/Tile, chroma 4:2:0/4:4:4,
 *          10-bit HDR toggle) emitting media.pipeline.switch and
 *          media.hdr.config.
 *       3. Glass-to-Glass latency waterfall (Capture + Encode + Packetize +
 *          Network + Dejitter + Decode + Render + E2EE from
 *          media.g2g.sample), color-coded against the <=16ms LAN /
 *          <=35ms WAN SLA.
 *       4. Native Service & OS Permissions card (host.service.status,
 *          host.driver.status, host.permissions.report) with
 *          green/amber/red status pills and remediation tips.
 *   - Pure helpers/constants: PATH_LABELS, NAT_LABELS, CODEC_LABELS,
 *     G2G_STAGES, SLA_LAN_MS / SLA_WAN_MS, classifyG2g, normalizers.
 *
 * Wire shapes mirror packages/protocol/src/v9-types.ts exactly (v:1):
 *   rtc.state            {roomId,state,activePath,selectedPair?}
 *   rtc.stats            {roomId,rttMs,jitterMs,lossPct,bitrateKbps,...}
 *   rtc.ice.config       {iceServers,iceTransportPolicy,natType,ttlSec,issuedAt}
 *   rtc.failover         {roomId,fromPath,toPath,reason,switchoverMs,makeBeforeBreak}
 *   media.hw.report      {roomId,platform,encoders[],decoders[],checkedAt}
 *   media.pipeline.switch{roomId,codec,encoderVendor,chroma,bitDepth,bitrateKbps,fps}
 *   media.hdr.config     {roomId,enabled,transfer,colorPrimaries,maxCll?,maxFall?,tonemapFallback?}
 *   media.g2g.sample     {roomId,seq,captureMs,encodeMs,packetizeMs,networkMs,
 *                         dejitterMs,decodeMs,renderMs,e2eeMs,totalMs,timestamp}
 *   host.service.status  {deviceId,installed,running,serviceManager,autoStart,version,uptimeSec}
 *   host.driver.status   {deviceId,platform,captureBackend,inputBackend,audioBackend,displayBackend,drivers[]}
 *   host.permissions.report {deviceId,platform,screenRecording,accessibility,microphone,inputDevice,remediation?}
 *
 * Every mount point is optional: a missing containerEl degrades to a silent
 * state-only component (no DOM, no throws). Rendering is strictly
 * textContent-based, so agent-supplied strings can never inject markup.
 */
(function (root, factory) {
  "use strict";
  var api = null;
  if (typeof module === "object" && module.exports) {
    api = factory();
    module.exports = api;
    module.exports.default = api;
    try {
      Object.keys(api).forEach(function (k) { module.exports[k] = api[k]; });
    } catch (e) { /* global attachment below still applies */ }
  }
  if (!api) api = factory();
  if (root) root.YoYoMediaP2pV9 = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* Constants (mirror packages/protocol/src/v9-types.ts)               */
  /* ------------------------------------------------------------------ */

  var ACTIVE_PATHS = ["p2p_direct", "p2p_stun", "turn_relay", "ws_relay"];

  var PATH_LABELS = {
    p2p_direct: "Direct P2P",
    p2p_stun: "STUN P2P",
    turn_relay: "TURN Relay",
    ws_relay: "WS Relay",
  };

  var PATH_TONES = {
    p2p_direct: "ok",
    p2p_stun: "ok",
    turn_relay: "warn",
    ws_relay: "neutral",
  };

  var NAT_TYPES = ["unknown", "open", "full_cone", "restricted_cone", "port_restricted", "symmetric"];

  var NAT_LABELS = {
    unknown: "Unknown",
    open: "Open",
    full_cone: "Full Cone",
    restricted_cone: "Restricted Cone",
    port_restricted: "Port Restricted",
    symmetric: "Symmetric",
  };

  var PIPELINE_CODECS = ["av1", "h265", "h264", "tile"];

  var CODEC_LABELS = {
    av1: "AV1",
    h265: "H.265",
    h264: "H.264",
    tile: "Tile",
  };

  var ENCODER_VENDORS = ["nvenc", "vaapi", "qsv", "amf", "videotoolbox", "software", "tile"];

  var CHROMAS = [420, 444];
  var BIT_DEPTHS = [8, 10];

  var HDR_TRANSFERS = ["sdr", "pq_hdr10", "hlg"];
  var COLOR_PRIMARIES = ["bt709", "bt2020"];

  var PERMISSION_STATUSES = ["granted", "denied", "unknown", "not_required"];

  var PERMISSION_LABELS = {
    screenRecording: "Screen Recording",
    accessibility: "Accessibility",
    microphone: "Microphone",
    inputDevice: "Input Device",
  };

  var PERMISSION_KEYS = ["screenRecording", "accessibility", "microphone", "inputDevice"];

  /* Default remediation copy used when the host sends no remediation list. */
  var DEFAULT_REMEDIATION = {
    screenRecording: "Enable Screen Recording for YoYoRemote in System Settings > Privacy & Security > Screen Recording.",
    accessibility: "Enable Accessibility for YoYoRemote in System Settings > Privacy & Security > Accessibility.",
    microphone: "Allow Microphone access for YoYoRemote in System Settings > Privacy & Security > Microphone.",
    inputDevice: "Grant Input Monitoring permission for YoYoRemote in System Settings > Privacy & Security > Input Monitoring.",
  };

  var SLA_LAN_MS = 16;
  var SLA_WAN_MS = 35;

  /* Waterfall stages in pipeline order. `field` is the media.g2g.sample key. */
  var G2G_STAGES = [
    { id: "capture", label: "Capture", field: "captureMs" },
    { id: "encode", label: "Encode", field: "encodeMs" },
    { id: "packetize", label: "Packetize", field: "packetizeMs" },
    { id: "network", label: "Network", field: "networkMs" },
    { id: "dejitter", label: "Dejitter", field: "dejitterMs" },
    { id: "decode", label: "Decode", field: "decodeMs" },
    { id: "render", label: "Render", field: "renderMs" },
    { id: "e2ee", label: "E2EE", field: "e2eeMs" },
  ];

  /* ------------------------------------------------------------------ */
  /* Small pure helpers                                                  */
  /* ------------------------------------------------------------------ */

  function isPlainObject(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
  }

  function num(value) {
    if (value == null || value === "") return null;
    var n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function str(value) {
    return value == null ? "" : String(value);
  }

  function inSet(list, value) {
    return list.indexOf(value) >= 0;
  }

  /* Format with at most 1 decimal, trimming a trailing ".0". */
  function trimNum(value) {
    var n = num(value);
    if (n == null) return "--";
    var r = Math.round(n * 10) / 10;
    if (Math.abs(r - Math.round(r)) < 1e-9) return String(Math.round(r));
    return String(r);
  }

  function formatMs(value) {
    var n = num(value);
    if (n == null) return "--";
    return trimNum(n) + " ms";
  }

  function formatPct(value) {
    var n = num(value);
    if (n == null) return "--";
    return trimNum(n) + "%";
  }

  function formatUptime(uptimeSec) {
    var total = num(uptimeSec);
    if (total == null || total < 0) return "--";
    var s = Math.floor(total);
    var d = Math.floor(s / 86400);
    var h = Math.floor((s % 86400) / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    if (d > 0) return d + "d " + h + "h " + m + "m uptime";
    if (h > 0) return h + "h " + m + "m uptime";
    if (m > 0) return m + "m " + sec + "s uptime";
    return sec + "s uptime";
  }

  function pathLabelFor(activePath) {
    var p = normalizeActivePath(activePath);
    return p ? PATH_LABELS[p] : "WS Relay";
  }

  function pathToneFor(activePath) {
    var p = normalizeActivePath(activePath);
    return p ? PATH_TONES[p] : "neutral";
  }

  function natLabelFor(natType) {
    var n = normalizeNatType(natType);
    return n ? NAT_LABELS[n] : "Unknown";
  }

  function normalizeActivePath(input) {
    if (input == null) return null;
    var raw = String(input);
    if (inSet(ACTIVE_PATHS, raw)) return raw;
    var key = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (key === "directp2p" || key === "p2pdirect" || key === "direct") return "p2p_direct";
    if (key === "stunp2p" || key === "p2pstun" || key === "stun") return "p2p_stun";
    if (key === "turnrelay" || key === "turn") return "turn_relay";
    if (key === "wsrelay" || key === "ws" || key === "relay") return "ws_relay";
    return null;
  }

  function normalizeNatType(input) {
    if (input == null) return null;
    var raw = String(input);
    if (inSet(NAT_TYPES, raw)) return raw;
    var key = raw.toLowerCase().replace(/[\s-]+/g, "_");
    if (inSet(NAT_TYPES, key)) return key;
    return null;
  }

  function normalizeCodec(input) {
    if (input == null) return null;
    var key = String(input).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (key === "av1") return "av1";
    if (key === "h265" || key === "hevc") return "h265";
    if (key === "h264" || key === "avc") return "h264";
    if (key === "tile") return "tile";
    return null;
  }

  function codecLabelFor(codec) {
    var c = normalizeCodec(codec);
    return c ? CODEC_LABELS[c] : str(codec);
  }

  function normalizeEncoderVendor(input) {
    if (input == null) return null;
    var raw = String(input);
    if (inSet(ENCODER_VENDORS, raw)) return raw;
    var key = raw.toLowerCase();
    if (key.indexOf("nvenc") >= 0 || key.indexOf("nvidia") >= 0) return "nvenc";
    if (key.indexOf("vaapi") >= 0) return "vaapi";
    if (key.indexOf("qsv") >= 0 || key.indexOf("onevpl") >= 0 || key.indexOf("intel") >= 0) return "qsv";
    if (key.indexOf("amf") >= 0 || key.indexOf("amd") >= 0) return "amf";
    if (key.indexOf("videotoolbox") >= 0 || key === "vt") return "videotoolbox";
    if (key.indexOf("tile") >= 0) return "tile";
    if (key.indexOf("software") >= 0 || key.indexOf("openh264") >= 0 || key.indexOf("libx264") >= 0 || key.indexOf("ffmpeg") >= 0) return "software";
    return null;
  }

  function normalizeChroma(input) {
    if (input == null) return null;
    var n = num(input);
    if (n != null) {
      var r = Math.round(n);
      if (r === 420 || r === 444) return r;
      return null;
    }
    var digits = String(input).replace(/[^0-9]/g, "");
    if (digits === "420") return 420;
    if (digits === "444") return 444;
    return null;
  }

  function chromaLabelFor(chroma) {
    return normalizeChroma(chroma) === 444 ? "4:4:4" : "4:2:0";
  }

  function normalizeBitDepth(input) {
    var n = num(input);
    if (n == null) return null;
    var r = Math.round(n);
    return r === 8 || r === 10 ? r : null;
  }

  /**
   * Classify a glass-to-glass total against the v9 SLA:
   *   <= lanMs (16)  -> "lan"  (within LAN SLA)
   *   <= wanMs (35)  -> "wan"  (within WAN SLA)
   *   otherwise      -> "over" (over SLA)
   */
  function classifyG2g(totalMs, opts) {
    opts = opts || {};
    var lan = num(opts.lanMs);
    var wan = num(opts.wanMs);
    if (lan == null || lan < 0) lan = SLA_LAN_MS;
    if (wan == null || wan < lan) wan = SLA_WAN_MS;
    var t = num(totalMs);
    if (t == null) {
      return { totalMs: null, tier: "none", withinLan: false, withinWan: false, lanMs: lan, wanMs: wan };
    }
    var tier = t <= lan ? "lan" : t <= wan ? "wan" : "over";
    return {
      totalMs: t,
      tier: tier,
      withinLan: tier === "lan",
      withinWan: tier === "lan" || tier === "wan",
      lanMs: lan,
      wanMs: wan,
    };
  }

  function g2gTierFor(totalMs, opts) {
    return classifyG2g(totalMs, opts).tier;
  }

  /* granted=green(ok) / denied=red(error) / unknown=amber(warn) / n/a=grey */
  function permissionTone(status) {
    var s = normalizePermissionStatus(status);
    if (s === "granted") return "ok";
    if (s === "denied") return "error";
    if (s === "unknown") return "warn";
    return "neutral";
  }

  function normalizePermissionStatus(input) {
    if (input == null) return "unknown";
    var raw = String(input);
    return inSet(PERMISSION_STATUSES, raw) ? raw : "unknown";
  }

  function permissionLabel(status) {
    var s = normalizePermissionStatus(status);
    if (s === "granted") return "Granted";
    if (s === "denied") return "Denied";
    if (s === "unknown") return "Unknown";
    return "Not required";
  }

  function serviceTone(service) {
    if (!service || !service.installed) return "error";
    return service.running ? "ok" : "warn";
  }

  function serviceLabel(service) {
    if (!service || !service.installed) return "Not installed";
    return service.running ? "Running" : "Stopped";
  }

  /* ------------------------------------------------------------------ */
  /* Shared DOM helpers (v7 house style)                                 */
  /* ------------------------------------------------------------------ */

  function docOf(opts) {
    if (opts && opts.doc) return opts.doc;
    if (opts && opts.containerEl && opts.containerEl.ownerDocument) return opts.containerEl.ownerDocument;
    if (opts && opts.container && opts.container.ownerDocument) return opts.container.ownerDocument;
    if (opts && opts.mountEl && opts.mountEl.ownerDocument) return opts.mountEl.ownerDocument;
    return typeof document !== "undefined" ? document : null;
  }

  function elOf(doc, tag, className, text) {
    if (!doc || typeof doc.createElement !== "function") return null;
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function on(el, ev, fn) {
    if (el && typeof el.addEventListener === "function") el.addEventListener(ev, fn);
  }

  function clear(el) {
    if (!el) return;
    if (typeof el.removeChild === "function") {
      while (el.firstChild) el.removeChild(el.firstChild);
      return;
    }
    el.textContent = "";
  }

  function setAttr(el, name, value) {
    if (el && typeof el.setAttribute === "function") el.setAttribute(name, String(value));
  }

  function setText(el, text) {
    if (el) el.textContent = String(text);
  }

  function setWidthPct(el, pct) {
    if (!el) return;
    var p = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
    var width = (Math.round(p * 100) / 100) + "%";
    try {
      if (el.style) el.style.width = width;
    } catch (e) { /* fall through to attribute */ }
    setAttr(el, "style", "width:" + width);
    setAttr(el, "data-pct", width);
  }

  /* ------------------------------------------------------------------ */
  /* MediaP2pHudV9                                                       */
  /* ------------------------------------------------------------------ */

  function MediaP2pHudV9(opts) {
    opts = opts || {};
    this.doc = docOf(opts);
    this.containerEl = opts.containerEl || opts.container || opts.mountEl || null;
    this.sendFn = typeof opts.send === "function" ? opts.send : null;
    this.hooks = opts.hooks || {};
    this.roomId = opts.roomId || opts.room || "default-room";
    this.deviceId = opts.deviceId || "";

    /* --- P2P / ICE state --- */
    this.rtcState = "new";
    this.activePath = "ws_relay";
    this.natType = "unknown";
    this.selectedPair = null;
    this.failoverCount = 0;
    this.rttMs = null;
    this.jitterMs = null;
    this.lossPct = null;
    this.bitrateKbps = null;
    this.candidateType = null;

    /* --- Media pipeline state --- */
    this.codec = normalizeCodec(opts.codec) || "h265";
    this.encoderVendor = normalizeEncoderVendor(opts.encoderVendor || opts.vendor) || (this.codec === "tile" ? "tile" : "nvenc");
    this.chroma = normalizeChroma(opts.chroma) || 420;
    this.bitDepth = normalizeBitDepth(opts.bitDepth) || 8;
    this.hdrEnabled = typeof opts.hdrEnabled === "boolean" ? opts.hdrEnabled : this.bitDepth === 10;
    this.hdrTransfer = inSet(HDR_TRANSFERS, opts.hdrTransfer) ? opts.hdrTransfer : this.hdrEnabled ? "pq_hdr10" : "sdr";
    this.hdrPrimaries = inSet(COLOR_PRIMARIES, opts.hdrPrimaries) ? opts.hdrPrimaries : this.hdrEnabled ? "bt2020" : "bt709";
    if (this.hdrEnabled && this.bitDepth === 8) this.bitDepth = 10;

    /* --- HW probe report --- */
    this.encoders = [];
    this.decoders = [];
    this.hwPlatform = "";
    this.hwCheckedAt = null;

    /* --- Glass-to-glass --- */
    this.g2g = null;
    this.g2gTier = "none";

    /* --- Native host health --- */
    this.service = null;
    this.driverStatus = null;
    this.permissions = null;

    this._build();
    this._renderAll();
  }

  MediaP2pHudV9.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  /** Emit one outbound protocol message via send/hook (never throws). */
  MediaP2pHudV9.prototype._send = function (msg) {
    try {
      if (this.sendFn) this.sendFn(msg);
    } catch (e) { /* transport errors must not break the HUD */ }
    try {
      if (typeof this.hooks.onSend === "function") this.hooks.onSend(msg);
    } catch (e) { /* ignore hook faults */ }
    var hookName = null;
    if (msg && msg.type === "rtc.failover") hookName = "onFailover";
    else if (msg && msg.type === "media.pipeline.switch") hookName = "onPipelineSwitch";
    else if (msg && msg.type === "media.hdr.config") hookName = "onHdrConfig";
    if (hookName) {
      try {
        if (typeof this.hooks[hookName] === "function") this.hooks[hookName](msg);
      } catch (e) { /* ignore hook faults */ }
    }
    return msg;
  };

  MediaP2pHudV9.prototype.setRoomId = function (roomId) {
    if (roomId != null && String(roomId) !== "") this.roomId = String(roomId);
    return this.roomId;
  };

  /* ------------------------------ build ------------------------------ */

  MediaP2pHudV9.prototype._section = function (name, title) {
    var doc = this.doc;
    var section = elOf(doc, "section", "v9-hud-section v9-hud-section--" + name);
    if (!section) return { section: null, body: null };
    setAttr(section, "data-section", name);
    setAttr(section, "data-testid", "v9-" + name + "-panel");
    var heading = elOf(doc, "h3", "v9-hud-title", title);
    var body = elOf(doc, "div", "v9-hud-body");
    if (heading) section.appendChild(heading);
    if (body) section.appendChild(body);
    return { section: section, body: body };
  };

  MediaP2pHudV9.prototype._build = function () {
    var doc = this.doc;
    this.rootEl = null;
    if (!doc || !this.containerEl) return;

    var root = elOf(doc, "div", "v9-media-p2p-hud");
    if (!root) return;
    setAttr(root, "data-media-p2p-hud", "1");
    this.rootEl = root;

    var self = this;

    /* ---- 1. Live Path & NAT ---- */
    var p2p = this._section("p2p", "Live Path & NAT");
    this.p2pSectionEl = p2p.section;
    if (p2p.body) {
      this.pathBadgeEl = elOf(doc, "span", "v9-path-badge", "WS Relay");
      setAttr(this.pathBadgeEl, "data-path-badge", "1");
      setAttr(this.pathBadgeEl, "data-active-path", this.activePath);
      p2p.body.appendChild(this.pathBadgeEl);

      this.rtcStateEl = elOf(doc, "span", "v9-p2p-stat", "");
      setAttr(this.rtcStateEl, "data-rtc-state", "1");
      p2p.body.appendChild(this.rtcStateEl);

      this.natEl = elOf(doc, "span", "v9-p2p-stat", "");
      setAttr(this.natEl, "data-nat-type", "1");
      p2p.body.appendChild(this.natEl);

      this.pairEl = elOf(doc, "span", "v9-p2p-stat", "");
      setAttr(this.pairEl, "data-selected-pair", "1");
      p2p.body.appendChild(this.pairEl);

      this.failoverEl = elOf(doc, "span", "v9-p2p-stat", "");
      setAttr(this.failoverEl, "data-failover-count", "1");
      p2p.body.appendChild(this.failoverEl);

      this.rttEl = elOf(doc, "span", "v9-p2p-stat", "");
      setAttr(this.rttEl, "data-rtt", "1");
      p2p.body.appendChild(this.rttEl);

      this.lossEl = elOf(doc, "span", "v9-p2p-stat", "");
      setAttr(this.lossEl, "data-loss", "1");
      p2p.body.appendChild(this.lossEl);

      this.bitrateEl = elOf(doc, "span", "v9-p2p-stat", "");
      setAttr(this.bitrateEl, "data-bitrate", "1");
      p2p.body.appendChild(this.bitrateEl);

      var actions = elOf(doc, "div", "v9-hud-actions");
      this.forceRelayEl = elOf(doc, "button", "v9-btn v9-btn--relay", "Force Relay");
      if (this.forceRelayEl) {
        this.forceRelayEl.type = "button";
        setAttr(this.forceRelayEl, "data-action", "force-relay");
        on(this.forceRelayEl, "click", function () { self.forceRelay(); });
        actions.appendChild(this.forceRelayEl);
      }
      this.retryP2pEl = elOf(doc, "button", "v9-btn v9-btn--retry", "Retry P2P");
      if (this.retryP2pEl) {
        this.retryP2pEl.type = "button";
        setAttr(this.retryP2pEl, "data-action", "retry-p2p");
        on(this.retryP2pEl, "click", function () { self.retryP2p(); });
        actions.appendChild(this.retryP2pEl);
      }
      p2p.body.appendChild(actions);
    }
    if (p2p.section) root.appendChild(p2p.section);

    /* ---- 2. GPU HW Codec & HDR hot-switcher ---- */
    var codec = this._section("codec", "GPU HW Codec & HDR Hot-Switcher");
    this.codecSectionEl = codec.section;
    if (codec.body) {
      this.pipelineSummaryEl = elOf(doc, "div", "v9-pipeline-summary", "");
      setAttr(this.pipelineSummaryEl, "data-pipeline-summary", "1");
      codec.body.appendChild(this.pipelineSummaryEl);

      this.encoderListEl = elOf(doc, "div", "v9-hw-list v9-hw-list--encoders");
      setAttr(this.encoderListEl, "data-encoder-list", "1");
      codec.body.appendChild(this.encoderListEl);

      this.decoderListEl = elOf(doc, "div", "v9-hw-list v9-hw-list--decoders");
      setAttr(this.decoderListEl, "data-decoder-list", "1");
      codec.body.appendChild(this.decoderListEl);

      var codecRow = elOf(doc, "div", "v9-codec-row");
      setAttr(codecRow, "data-codec-row", "1");
      this.codecBtns = {};
      PIPELINE_CODECS.forEach(function (c) {
        var btn = elOf(doc, "button", "v9-btn v9-codec-btn", CODEC_LABELS[c]);
        if (!btn) return;
        btn.type = "button";
        setAttr(btn, "data-codec", c);
        setAttr(btn, "aria-pressed", "false");
        on(btn, "click", function () { self.switchCodec(c); });
        self.codecBtns[c] = btn;
        codecRow.appendChild(btn);
      });
      codec.body.appendChild(codecRow);

      var chromaRow = elOf(doc, "div", "v9-codec-row v9-chroma-row");
      setAttr(chromaRow, "data-chroma-row", "1");
      this.chromaBtns = {};
      CHROMAS.forEach(function (ch) {
        var btn = elOf(doc, "button", "v9-btn v9-chroma-btn", chromaLabelFor(ch));
        if (!btn) return;
        btn.type = "button";
        setAttr(btn, "data-chroma", String(ch));
        setAttr(btn, "aria-pressed", "false");
        on(btn, "click", function () { self.setChroma(ch); });
        self.chromaBtns[String(ch)] = btn;
        chromaRow.appendChild(btn);
      });
      codec.body.appendChild(chromaRow);

      this.hdrToggleEl = elOf(doc, "button", "v9-btn v9-hdr-toggle", "10-bit HDR");
      if (this.hdrToggleEl) {
        this.hdrToggleEl.type = "button";
        setAttr(this.hdrToggleEl, "data-hdr-toggle", "1");
        setAttr(this.hdrToggleEl, "role", "switch");
        setAttr(this.hdrToggleEl, "aria-checked", "false");
        setAttr(this.hdrToggleEl, "aria-pressed", "false");
        on(this.hdrToggleEl, "click", function () { self.toggleHdr(); });
        codec.body.appendChild(this.hdrToggleEl);
      }

      this.bitDepthEl = elOf(doc, "span", "v9-p2p-stat", "");
      setAttr(this.bitDepthEl, "data-bitdepth", "1");
      codec.body.appendChild(this.bitDepthEl);
      this.vendorEl = elOf(doc, "span", "v9-p2p-stat", "");
      setAttr(this.vendorEl, "data-encoder-vendor", "1");
      codec.body.appendChild(this.vendorEl);
    }
    if (codec.section) root.appendChild(codec.section);

    /* ---- 3. Glass-to-Glass waterfall ---- */
    var g2g = this._section("g2g", "Glass-to-Glass Latency Waterfall");
    this.g2gSectionEl = g2g.section;
    if (g2g.body) {
      this.g2gTotalEl = elOf(doc, "span", "v9-g2g-total", "--");
      setAttr(this.g2gTotalEl, "data-g2g-total", "1");
      g2g.body.appendChild(this.g2gTotalEl);

      this.g2gSlaEl = elOf(doc, "span", "v9-g2g-sla", "Awaiting sample");
      setAttr(this.g2gSlaEl, "data-g2g-sla", "1");
      g2g.body.appendChild(this.g2gSlaEl);

      this.waterfallEl = elOf(doc, "div", "v9-g2g-waterfall");
      setAttr(this.waterfallEl, "data-g2g-waterfall", "1");
      setAttr(this.waterfallEl, "data-tier", "none");
      this.segmentEls = {};
      G2G_STAGES.forEach(function (stage) {
        var seg = elOf(doc, "div", "v9-g2g-segment v9-g2g-segment--" + stage.id, "");
        if (!seg) return;
        setAttr(seg, "data-stage", stage.id);
        setAttr(seg, "data-stage-label", stage.label);
        setAttr(seg, "data-ms", "0");
        setAttr(seg, "title", stage.label + ": 0 ms");
        setWidthPct(seg, 0);
        self.segmentEls[stage.id] = seg;
        self.waterfallEl.appendChild(seg);
      });
      g2g.body.appendChild(this.waterfallEl);

      var scale = elOf(doc, "div", "v9-g2g-scale", "LAN \u226416ms \u00b7 WAN \u226435ms");
      setAttr(scale, "data-g2g-scale", "1");
      g2g.body.appendChild(scale);

      this.legendEl = elOf(doc, "div", "v9-g2g-legend");
      setAttr(this.legendEl, "data-g2g-legend", "1");
      this.legendValueEls = {};
      G2G_STAGES.forEach(function (stage) {
        var row = elOf(doc, "span", "v9-g2g-legend-row");
        if (!row) return;
        setAttr(row, "data-stage", stage.id);
        row.appendChild(elOf(doc, "span", "v9-g2g-legend-label", stage.label));
        var val = elOf(doc, "span", "v9-g2g-legend-value", "--");
        setAttr(val, "data-g2g-value", stage.id);
        row.appendChild(val);
        self.legendValueEls[stage.id] = val;
        self.legendEl.appendChild(row);
      });
      g2g.body.appendChild(this.legendEl);
    }
    if (g2g.section) root.appendChild(g2g.section);

    /* ---- 4. Native host health ---- */
    var host = this._section("host", "Native Service & OS Permissions");
    this.hostSectionEl = host.section;
    if (host.body) {
      this.serviceBodyEl = elOf(doc, "div", "v9-host-card v9-service-card");
      setAttr(this.serviceBodyEl, "data-service-status", "1");
      host.body.appendChild(this.serviceBodyEl);

      this.driverBodyEl = elOf(doc, "div", "v9-host-card v9-driver-card");
      setAttr(this.driverBodyEl, "data-driver-status", "1");
      host.body.appendChild(this.driverBodyEl);

      this.permBodyEl = elOf(doc, "div", "v9-host-card v9-permissions-card");
      setAttr(this.permBodyEl, "data-permissions", "1");
      host.body.appendChild(this.permBodyEl);

      this.remediationEl = elOf(doc, "ul", "v9-remediation");
      setAttr(this.remediationEl, "data-remediation", "1");
      host.body.appendChild(this.remediationEl);
    }
    if (host.section) root.appendChild(host.section);

    clear(this.containerEl);
    this.containerEl.appendChild(root);
  };

  /* ------------------------------ render ------------------------------ */

  MediaP2pHudV9.prototype._renderAll = function () {
    this._renderP2p();
    this._renderCodec();
    this._renderHwLists();
    this._renderG2g();
    this._renderHost();
  };

  MediaP2pHudV9.prototype._renderP2p = function () {
    if (this.pathBadgeEl) {
      setText(this.pathBadgeEl, pathLabelFor(this.activePath));
      setAttr(this.pathBadgeEl, "data-active-path", this.activePath);
      setAttr(this.pathBadgeEl, "data-path-tone", pathToneFor(this.activePath));
      this.pathBadgeEl.className = "v9-path-badge is-" + pathToneFor(this.activePath);
    }
    setText(this.rtcStateEl, this.rtcState);
    if (this.natEl) setText(this.natEl, "NAT: " + natLabelFor(this.natType));
    if (this.natEl) setAttr(this.natEl, "data-nat-value", this.natType);
    if (this.pairEl) {
      if (this.selectedPair) {
        setText(
          this.pairEl,
          this.selectedPair.localType + " \u2194 " + this.selectedPair.remoteType +
            " \u00b7 " + this.selectedPair.protocol + " \u00b7 " + formatMs(this.selectedPair.rttMs)
        );
        setAttr(this.pairEl, "data-pair-local", this.selectedPair.localType);
        setAttr(this.pairEl, "data-pair-remote", this.selectedPair.remoteType);
      } else {
        setText(this.pairEl, "--");
      }
    }
    setText(this.failoverEl, "Failovers: " + this.failoverCount);
    setText(this.rttEl, "RTT " + formatMs(this.rttMs));
    setText(this.lossEl, "Loss " + formatPct(this.lossPct));
    setText(
      this.bitrateEl,
      this.bitrateKbps == null ? "Bitrate --" : "Bitrate " + trimNum(this.bitrateKbps) + " kbps"
    );
    if (this.rootEl) {
      setAttr(this.rootEl, "data-active-path", this.activePath);
      setAttr(this.rootEl, "data-nat-type", this.natType);
      setAttr(this.rootEl, "data-rtc-state", this.rtcState);
      setAttr(this.rootEl, "data-failover-count", String(this.failoverCount));
    }
    if (this.containerEl && this.containerEl !== this.rootEl) {
      setAttr(this.containerEl, "data-active-path", this.activePath);
    }
  };

  MediaP2pHudV9.prototype._pipelineSummaryText = function () {
    return (
      codecLabelFor(this.codec) + " \u00b7 " + this.encoderVendor + " \u00b7 " +
      chromaLabelFor(this.chroma) + " \u00b7 " + this.bitDepth + "-bit" +
      (this.hdrEnabled ? " \u00b7 HDR" : "")
    );
  };

  MediaP2pHudV9.prototype._renderCodec = function () {
    setText(this.pipelineSummaryEl, this._pipelineSummaryText());
    setText(this.bitDepthEl, this.bitDepth + "-bit");
    setText(this.vendorEl, this.encoderVendor);
    if (this.rootEl) {
      setAttr(this.rootEl, "data-codec", this.codec);
      setAttr(this.rootEl, "data-encoder-vendor", this.encoderVendor);
      setAttr(this.rootEl, "data-chroma", String(this.chroma));
      setAttr(this.rootEl, "data-bitdepth", String(this.bitDepth));
      setAttr(this.rootEl, "data-hdr-enabled", this.hdrEnabled ? "1" : "0");
    }
    if (this.codecBtns) {
      for (var c in this.codecBtns) {
        if (!Object.prototype.hasOwnProperty.call(this.codecBtns, c)) continue;
        var btn = this.codecBtns[c];
        var active = c === this.codec;
        setAttr(btn, "aria-pressed", active ? "true" : "false");
        if (btn.classList) btn.classList.toggle("is-active", active);
      }
    }
    if (this.chromaBtns) {
      for (var k in this.chromaBtns) {
        if (!Object.prototype.hasOwnProperty.call(this.chromaBtns, k)) continue;
        var cbtn = this.chromaBtns[k];
        var cactive = Number(k) === this.chroma;
        setAttr(cbtn, "aria-pressed", cactive ? "true" : "false");
        if (cbtn.classList) cbtn.classList.toggle("is-active", cactive);
      }
    }
    if (this.hdrToggleEl) {
      setAttr(this.hdrToggleEl, "aria-checked", this.hdrEnabled ? "true" : "false");
      setAttr(this.hdrToggleEl, "aria-pressed", this.hdrEnabled ? "true" : "false");
      if (this.hdrToggleEl.classList) this.hdrToggleEl.classList.toggle("is-active", this.hdrEnabled);
    }
  };

  function normalizeHwEntry(entry) {
    var e = isPlainObject(entry) ? entry : {};
    var formats = Array.isArray(e.pixelFormats)
      ? e.pixelFormats.filter(function (f) { return typeof f === "string" && f !== ""; }).map(function (f) { return String(f); })
      : [];
    return {
      vendor: str(e.vendor),
      vendorNorm: normalizeEncoderVendor(e.vendor),
      codec: str(e.codec),
      codecNorm: normalizeCodec(e.codec),
      pixelFormats: formats,
      maxWidth: num(e.maxWidth),
      maxHeight: num(e.maxHeight),
      maxFps: num(e.maxFps),
      hwAccelerated: e.hwAccelerated === true,
      verified: e.verified === true,
    };
  }

  MediaP2pHudV9.prototype._vendorForCodec = function (codec) {
    var wanted = normalizeCodec(codec);
    if (!wanted) return null;
    var tiers = [[], [], []];
    for (var i = 0; i < this.encoders.length; i++) {
      var e = this.encoders[i];
      if (e.codecNorm !== wanted) continue;
      if (e.verified && e.hwAccelerated) tiers[0].push(e);
      else if (e.verified) tiers[1].push(e);
      else tiers[2].push(e);
    }
    for (var t = 0; t < tiers.length; t++) {
      if (tiers[t].length && tiers[t][0].vendorNorm) return tiers[t][0].vendorNorm;
    }
    return null;
  };

  MediaP2pHudV9.prototype._hwCardEl = function (entry, kind) {
    var doc = this.doc;
    var card = elOf(doc, "div", "v9-hw-card");
    if (!card) return null;
    setAttr(card, "data-kind", kind);
    setAttr(card, "data-vendor", entry.vendorNorm || entry.vendor);
    setAttr(card, "data-codec", entry.codecNorm || entry.codec);
    setAttr(card, "data-hw", entry.hwAccelerated ? "1" : "0");
    setAttr(card, "data-verified", entry.verified ? "1" : "0");
    if (card.classList) card.classList.toggle("is-hw", entry.hwAccelerated);

    var title = entry.vendorNorm || entry.vendor || "unknown";
    var codecText = entry.codecNorm ? codecLabelFor(entry.codecNorm) : entry.codec;
    var head = elOf(doc, "span", "v9-hw-card-title", title + " " + codecText);
    card.appendChild(head);

    var detailParts = [];
    if (entry.pixelFormats.length) detailParts.push(entry.pixelFormats.join("/"));
    if (entry.maxWidth != null && entry.maxHeight != null) {
      detailParts.push(trimNum(entry.maxWidth) + "\u00d7" + trimNum(entry.maxHeight));
    }
    if (entry.maxFps != null) detailParts.push(trimNum(entry.maxFps) + "fps");
    if (detailParts.length) {
      card.appendChild(elOf(doc, "span", "v9-hw-card-detail", detailParts.join(" \u00b7 ")));
    }
    var badges = elOf(doc, "span", "v9-hw-badges");
    if (entry.hwAccelerated) {
      var hw = elOf(doc, "span", "v9-hw-badge is-hw", "HW");
      setAttr(hw, "data-hw-badge", "1");
      badges.appendChild(hw);
    }
    if (entry.verified) {
      var ver = elOf(doc, "span", "v9-hw-badge is-verified", "Verified");
      setAttr(ver, "data-verified-badge", "1");
      badges.appendChild(ver);
    }
    card.appendChild(badges);

    if (kind === "encoder") {
      var self = this;
      var codecNorm = entry.codecNorm;
      var vendorNorm = entry.vendorNorm;
      on(card, "click", function () {
        if (codecNorm) self.switchCodec(codecNorm, vendorNorm ? { encoderVendor: vendorNorm } : undefined);
      });
    }
    return card;
  };

  MediaP2pHudV9.prototype._renderHwLists = function () {
    if (this.encoderListEl) {
      clear(this.encoderListEl);
      setAttr(this.encoderListEl, "data-encoder-count", String(this.encoders.length));
      if (!this.encoders.length) {
        var emptyE = elOf(this.doc, "span", "v9-muted", "No HW encoders reported yet");
        if (emptyE) this.encoderListEl.appendChild(emptyE);
      }
      for (var i = 0; i < this.encoders.length; i++) {
        var cardE = this._hwCardEl(this.encoders[i], "encoder");
        if (cardE) this.encoderListEl.appendChild(cardE);
      }
    }
    if (this.decoderListEl) {
      clear(this.decoderListEl);
      setAttr(this.decoderListEl, "data-decoder-count", String(this.decoders.length));
      if (!this.decoders.length) {
        var emptyD = elOf(this.doc, "span", "v9-muted", "No HW decoders reported yet");
        if (emptyD) this.decoderListEl.appendChild(emptyD);
      }
      for (var j = 0; j < this.decoders.length; j++) {
        var cardD = this._hwCardEl(this.decoders[j], "decoder");
        if (cardD) this.decoderListEl.appendChild(cardD);
      }
    }
    if (this.rootEl) {
      setAttr(this.rootEl, "data-encoder-count", String(this.encoders.length));
      setAttr(this.rootEl, "data-decoder-count", String(this.decoders.length));
      if (this.hwPlatform) setAttr(this.rootEl, "data-hw-platform", this.hwPlatform);
    }
  };

  MediaP2pHudV9.prototype._renderG2g = function () {
    var sample = this.g2g;
    if (this.waterfallEl) {
      setAttr(this.waterfallEl, "data-tier", this.g2gTier);
      setAttr(
        this.waterfallEl,
        "data-total-ms",
        sample && sample.totalMs != null ? String(sample.totalMs) : ""
      );
    }
    if (this.rootEl) {
      setAttr(this.rootEl, "data-g2g-tier", this.g2gTier);
      setAttr(
        this.rootEl,
        "data-g2g-total",
        sample && sample.totalMs != null ? String(sample.totalMs) : ""
      );
    }
    if (this.waterfallEl && this.waterfallEl.classList) {
      this.waterfallEl.classList.remove("is-lan");
      this.waterfallEl.classList.remove("is-wan");
      this.waterfallEl.classList.remove("is-over");
      if (this.g2gTier === "lan") this.waterfallEl.classList.add("is-lan");
      else if (this.g2gTier === "wan") this.waterfallEl.classList.add("is-wan");
      else if (this.g2gTier === "over") this.waterfallEl.classList.add("is-over");
    }

    if (!sample) {
      setText(this.g2gTotalEl, "--");
      if (this.g2gSlaEl) {
        setText(this.g2gSlaEl, "Awaiting sample");
        this.g2gSlaEl.className = "v9-g2g-sla";
      }
      for (var s = 0; s < G2G_STAGES.length; s++) {
        var st0 = G2G_STAGES[s];
        if (this.segmentEls && this.segmentEls[st0.id]) {
          setWidthPct(this.segmentEls[st0.id], 0);
          setAttr(this.segmentEls[st0.id], "data-ms", "0");
          setAttr(this.segmentEls[st0.id], "title", st0.label + ": 0 ms");
        }
        if (this.legendValueEls) setText(this.legendValueEls[st0.id], "--");
      }
      return;
    }

    var total = num(sample.totalMs);
    if (total == null || total <= 0) {
      total = 0;
      for (var i = 0; i < G2G_STAGES.length; i++) {
        var v = num(sample[G2G_STAGES[i].field]);
        if (v != null && v > 0) total += v;
      }
    }
    setText(this.g2gTotalEl, formatMs(sample.totalMs != null ? sample.totalMs : total));

    if (this.g2gSlaEl) {
      var cls = "v9-g2g-sla";
      var label = "";
      if (this.g2gTier === "lan") {
        label = "\u226416ms LAN SLA";
        cls += " is-ok";
      } else if (this.g2gTier === "wan") {
        label = "\u226435ms WAN SLA";
        cls += " is-warn";
      } else if (this.g2gTier === "over") {
        label = "Over SLA (>35ms)";
        cls += " is-error";
      } else {
        label = "Awaiting sample";
      }
      setText(this.g2gSlaEl, label);
      this.g2gSlaEl.className = cls;
      setAttr(this.g2gSlaEl, "data-tier", this.g2gTier);
    }

    for (var k = 0; k < G2G_STAGES.length; k++) {
      var stage = G2G_STAGES[k];
      var ms = num(sample[stage.field]);
      var val = ms == null ? 0 : Math.max(0, ms);
      var pct = total > 0 ? (val / total) * 100 : 0;
      if (this.segmentEls && this.segmentEls[stage.id]) {
        setWidthPct(this.segmentEls[stage.id], pct);
        setAttr(this.segmentEls[stage.id], "data-ms", String(val));
        setAttr(this.segmentEls[stage.id], "title", stage.label + ": " + formatMs(val));
      }
      if (this.legendValueEls) setText(this.legendValueEls[stage.id], formatMs(val));
    }
  };

  MediaP2pHudV9.prototype._pillEl = function (text, tone, pillName) {
    var pill = elOf(this.doc, "span", "v9-pill is-" + tone, text);
    if (!pill) return null;
    setAttr(pill, "data-pill", pillName || "");
    setAttr(pill, "data-tone", tone);
    return pill;
  };

  MediaP2pHudV9.prototype._hostRowEl = function (label, valueText) {
    var row = elOf(this.doc, "div", "v9-host-row");
    if (!row) return null;
    row.appendChild(elOf(this.doc, "span", "v9-host-row-label", label));
    row.appendChild(elOf(this.doc, "span", "v9-host-row-value", valueText));
    return row;
  };

  MediaP2pHudV9.prototype._renderHost = function () {
    var doc = this.doc;

    /* Service card */
    if (this.serviceBodyEl) {
      clear(this.serviceBodyEl);
      setAttr(this.serviceBodyEl, "data-service-tone", serviceTone(this.service));
      var svcPill = this._pillEl(
        this.service ? serviceLabel(this.service) : "Unknown",
        serviceTone(this.service),
        "service"
      );
      if (svcPill) this.serviceBodyEl.appendChild(svcPill);
      if (this.service) {
        setAttr(this.serviceBodyEl, "data-installed", this.service.installed ? "1" : "0");
        setAttr(this.serviceBodyEl, "data-running", this.service.running ? "1" : "0");
        setAttr(this.serviceBodyEl, "data-manager", this.service.serviceManager);
        var rows = [
          ["Manager", this.service.serviceManager || "--"],
          ["Version", this.service.version || "--"],
          ["Auto-start", this.service.autoStart ? "On" : "Off"],
          ["Uptime", formatUptime(this.service.uptimeSec)],
        ];
        for (var i = 0; i < rows.length; i++) {
          var r = this._hostRowEl(rows[i][0], rows[i][1]);
          if (r) this.serviceBodyEl.appendChild(r);
        }
      } else {
        var waiting = elOf(doc, "span", "v9-muted", "Awaiting service status\u2026");
        if (waiting) this.serviceBodyEl.appendChild(waiting);
      }
    }

    /* Driver card */
    if (this.driverBodyEl) {
      clear(this.driverBodyEl);
      var drv = this.driverStatus;
      if (drv) {
        setAttr(this.driverBodyEl, "data-platform", drv.platform);
        var backends = [
          ["Capture", drv.captureBackend],
          ["Input", drv.inputBackend],
          ["Audio", drv.audioBackend],
          ["Display", drv.displayBackend],
        ];
        for (var b = 0; b < backends.length; b++) {
          var brow = this._hostRowEl(backends[b][0] + " backend", backends[b][1] || "--");
          if (brow) this.driverBodyEl.appendChild(brow);
        }
        for (var d = 0; d < drv.drivers.length; d++) {
          var entry = drv.drivers[d];
          var drow = elOf(doc, "div", "v9-driver-row");
          if (!drow) continue;
          setAttr(drow, "data-driver", entry.name);
          setAttr(drow, "data-kind", entry.kind);
          setAttr(drow, "data-available", entry.available ? "1" : "0");
          var detail = entry.name + " (" + entry.kind + ")";
          if (entry.version) detail += " v" + entry.version;
          if (entry.detail) detail += " \u00b7 " + entry.detail;
          drow.appendChild(elOf(doc, "span", "v9-driver-name", detail));
          var dpill = this._pillEl(
            entry.available ? "Available" : "Unavailable",
            entry.available ? "ok" : "error",
            "driver:" + entry.name
          );
          if (dpill) drow.appendChild(dpill);
          this.driverBodyEl.appendChild(drow);
        }
        if (!drv.drivers.length) {
          var none = elOf(doc, "span", "v9-muted", "No drivers reported");
          if (none) this.driverBodyEl.appendChild(none);
        }
      } else {
        var dwait = elOf(doc, "span", "v9-muted", "Awaiting driver status\u2026");
        if (dwait) this.driverBodyEl.appendChild(dwait);
      }
    }

    /* Permissions card + remediation */
    if (this.permBodyEl) {
      clear(this.permBodyEl);
      var perms = this.permissions;
      for (var p = 0; p < PERMISSION_KEYS.length; p++) {
        var key = PERMISSION_KEYS[p];
        var status = perms ? normalizePermissionStatus(perms[key]) : "unknown";
        var prow = elOf(doc, "div", "v9-permission-row");
        if (!prow) continue;
        setAttr(prow, "data-permission", key);
        setAttr(prow, "data-status", status);
        prow.appendChild(elOf(doc, "span", "v9-permission-label", PERMISSION_LABELS[key]));
        var pill = this._pillEl(permissionLabel(status), permissionTone(status), "permission:" + key);
        if (pill) prow.appendChild(pill);
        this.permBodyEl.appendChild(prow);
      }
      if (perms && perms.platform) setAttr(this.permBodyEl, "data-platform", perms.platform);
    }

    if (this.remediationEl) {
      clear(this.remediationEl);
      var tips = this._remediationTips();
      setAttr(this.remediationEl, "data-tip-count", String(tips.length));
      for (var t = 0; t < tips.length; t++) {
        var li = elOf(doc, "li", "v9-remediation-tip", tips[t]);
        if (li) this.remediationEl.appendChild(li);
      }
    }

    if (this.rootEl) {
      setAttr(this.rootEl, "data-service-tone", serviceTone(this.service));
    }
  };

  MediaP2pHudV9.prototype._remediationTips = function () {
    var perms = this.permissions;
    if (perms && Array.isArray(perms.remediation) && perms.remediation.length) {
      return perms.remediation
        .filter(function (r) { return typeof r === "string" && r !== ""; })
        .map(function (r) { return String(r); });
    }
    if (!perms) return ["Awaiting permissions report\u2026"];
    var tips = [];
    for (var i = 0; i < PERMISSION_KEYS.length; i++) {
      var key = PERMISSION_KEYS[i];
      if (normalizePermissionStatus(perms[key]) === "denied") tips.push(DEFAULT_REMEDIATION[key]);
    }
    if (!tips.length) tips.push("No remediation needed.");
    return tips;
  };

  /* ------------------------------ inbound ------------------------------ */

  MediaP2pHudV9.prototype.setNatType = function (natType) {
    var n = normalizeNatType(natType);
    if (n) this.natType = n;
    this._renderP2p();
    return this.natType;
  };

  MediaP2pHudV9.prototype.applyRtcState = function (msg) {
    if (!isPlainObject(msg)) return false;
    if (typeof msg.state === "string" && msg.state !== "") this.rtcState = msg.state;
    var path = normalizeActivePath(msg.activePath);
    if (path) this.activePath = path;
    if (isPlainObject(msg.selectedPair)) {
      var pair = msg.selectedPair;
      this.selectedPair = {
        localType: normalizeCandidateType(pair.localType) || str(pair.localType),
        remoteType: normalizeCandidateType(pair.remoteType) || str(pair.remoteType),
        protocol: str(pair.protocol) || "udp",
        rttMs: num(pair.rttMs),
      };
    }
    this._renderP2p();
    return true;
  };

  function normalizeCandidateType(input) {
    var raw = str(input);
    return ["host", "srflx", "prflx", "relay"].indexOf(raw) >= 0 ? raw : null;
  }

  MediaP2pHudV9.prototype.applyRtcStats = function (msg) {
    if (!isPlainObject(msg)) return false;
    var rtt = num(msg.rttMs);
    if (rtt != null) this.rttMs = rtt;
    var jitter = num(msg.jitterMs);
    if (jitter != null) this.jitterMs = jitter;
    var loss = num(msg.lossPct);
    if (loss != null) this.lossPct = loss;
    var bitrate = num(msg.bitrateKbps);
    if (bitrate != null) this.bitrateKbps = Math.round(bitrate);
    var cand = normalizeCandidateType(msg.candidateType);
    if (cand) this.candidateType = cand;
    var path = normalizeActivePath(msg.activePath);
    if (path) this.activePath = path;
    this._renderP2p();
    return true;
  };

  MediaP2pHudV9.prototype.applyRtcIceConfig = function (msg) {
    if (!isPlainObject(msg)) return false;
    var n = normalizeNatType(msg.natType);
    if (n) this.natType = n;
    this._renderP2p();
    return true;
  };

  /** Inbound failover event: new path + bump the counter (never re-emits). */
  MediaP2pHudV9.prototype.applyFailover = function (msg) {
    if (!isPlainObject(msg)) return false;
    var to = normalizeActivePath(msg.toPath);
    if (to) this.activePath = to;
    var from = normalizeActivePath(msg.fromPath);
    if (from && to && from !== to) { /* keep toPath as authoritative */ }
    this.failoverCount += 1;
    this._renderP2p();
    return true;
  };

  MediaP2pHudV9.prototype.applyHwReport = function (msg) {
    if (!isPlainObject(msg)) return false;
    var encoders = Array.isArray(msg.encoders) ? msg.encoders : [];
    var decoders = Array.isArray(msg.decoders) ? msg.decoders : [];
    this.encoders = encoders.map(normalizeHwEntry);
    this.decoders = decoders.map(normalizeHwEntry);
    this.hwPlatform = str(msg.platform);
    var checkedAt = num(msg.checkedAt);
    this.hwCheckedAt = checkedAt;
    this._renderHwLists();
    return true;
  };

  MediaP2pHudV9.prototype.applyG2gSample = function (msg) {
    if (!isPlainObject(msg)) return false;
    var sample = {};
    for (var i = 0; i < G2G_STAGES.length; i++) {
      var f = G2G_STAGES[i].field;
      var v = num(msg[f]);
      sample[f] = v == null ? 0 : Math.max(0, v);
    }
    var seq = num(msg.seq);
    sample.seq = seq == null ? null : Math.round(seq);
    var timestamp = num(msg.timestamp);
    sample.timestamp = timestamp;
    var total = num(msg.totalMs);
    if (total == null) {
      total = 0;
      for (var j = 0; j < G2G_STAGES.length; j++) total += sample[G2G_STAGES[j].field];
    }
    sample.totalMs = Math.max(0, total);
    this.g2g = sample;
    this.g2gTier = classifyG2g(sample.totalMs).tier;
    this._renderG2g();
    return true;
  };

  MediaP2pHudV9.prototype.applyServiceStatus = function (msg) {
    if (!isPlainObject(msg)) return false;
    this.service = {
      installed: msg.installed === true,
      running: msg.running === true,
      serviceManager: str(msg.serviceManager),
      autoStart: msg.autoStart === true,
      version: str(msg.version),
      uptimeSec: num(msg.uptimeSec),
    };
    this._renderHost();
    return true;
  };

  MediaP2pHudV9.prototype.applyDriverStatus = function (msg) {
    if (!isPlainObject(msg)) return false;
    var drivers = Array.isArray(msg.drivers) ? msg.drivers : [];
    this.driverStatus = {
      platform: str(msg.platform),
      captureBackend: str(msg.captureBackend),
      inputBackend: str(msg.inputBackend),
      audioBackend: str(msg.audioBackend),
      displayBackend: str(msg.displayBackend),
      drivers: drivers.map(function (d) {
        var e = isPlainObject(d) ? d : {};
        return {
          name: str(e.name),
          kind: str(e.kind),
          available: e.available === true,
          version: e.version == null ? "" : str(e.version),
          detail: e.detail == null ? "" : str(e.detail),
        };
      }),
    };
    this._renderHost();
    return true;
  };

  MediaP2pHudV9.prototype.applyPermissionsReport = function (msg) {
    if (!isPlainObject(msg)) return false;
    var report = {
      platform: str(msg.platform),
      remediation: Array.isArray(msg.remediation)
        ? msg.remediation.filter(function (r) { return typeof r === "string"; }).map(function (r) { return String(r); })
        : [],
    };
    for (var i = 0; i < PERMISSION_KEYS.length; i++) {
      report[PERMISSION_KEYS[i]] = normalizePermissionStatus(msg[PERMISSION_KEYS[i]]);
    }
    this.permissions = report;
    this._renderHost();
    return true;
  };

  MediaP2pHudV9.prototype.applyPipelineSwitch = function (msg) {
    if (!isPlainObject(msg)) return false;
    var codec = normalizeCodec(msg.codec);
    if (codec) this.codec = codec;
    var vendor = normalizeEncoderVendor(msg.encoderVendor);
    if (vendor) this.encoderVendor = vendor;
    var chroma = normalizeChroma(msg.chroma);
    if (chroma != null) this.chroma = chroma;
    var depth = normalizeBitDepth(msg.bitDepth);
    if (depth != null) this.bitDepth = depth;
    var bitrate = num(msg.bitrateKbps);
    if (bitrate != null) this.bitrateKbps = Math.round(bitrate);
    this._renderCodec();
    return true;
  };

  MediaP2pHudV9.prototype.applyHdrConfig = function (msg) {
    if (!isPlainObject(msg)) return false;
    if (typeof msg.enabled === "boolean") this.hdrEnabled = msg.enabled;
    if (inSet(HDR_TRANSFERS, msg.transfer)) this.hdrTransfer = msg.transfer;
    if (inSet(COLOR_PRIMARIES, msg.colorPrimaries)) this.hdrPrimaries = msg.colorPrimaries;
    if (this.hdrEnabled) this.bitDepth = 10;
    this._renderCodec();
    return true;
  };

  /**
   * Dispatch one inbound v9 protocol message. Returns true when the type
   * was handled, false otherwise. Never throws on garbage input.
   */
  MediaP2pHudV9.prototype.handleMessage = function (msg) {
    if (!isPlainObject(msg) || typeof msg.type !== "string") return false;
    switch (msg.type) {
      case "rtc.state": return this.applyRtcState(msg);
      case "rtc.stats": return this.applyRtcStats(msg);
      case "rtc.ice.config": return this.applyRtcIceConfig(msg);
      case "rtc.failover": return this.applyFailover(msg);
      case "media.hw.report": return this.applyHwReport(msg);
      case "media.g2g.sample": return this.applyG2gSample(msg);
      case "media.pipeline.switch": return this.applyPipelineSwitch(msg);
      case "media.hdr.config": return this.applyHdrConfig(msg);
      case "host.service.status": return this.applyServiceStatus(msg);
      case "host.driver.status": return this.applyDriverStatus(msg);
      case "host.permissions.report": return this.applyPermissionsReport(msg);
      default: return false;
    }
  };

  /* ------------------------------ outbound ------------------------------ */

  MediaP2pHudV9.prototype._manualFailover = function (toPath) {
    var from = normalizeActivePath(this.activePath) || "ws_relay";
    var msg = {
      v: 1,
      type: "rtc.failover",
      roomId: this.roomId || "default-room",
      fromPath: from,
      toPath: toPath,
      reason: "manual",
      switchoverMs: 0,
      makeBeforeBreak: false,
    };
    this.activePath = toPath;
    this.failoverCount += 1;
    this.rtcState = toPath === "turn_relay" ? "relay_fallback" : this.rtcState;
    this._renderP2p();
    this._send(msg);
    return msg;
  };

  /** Manual switch onto the TURN relay path. Emits rtc.failover. */
  MediaP2pHudV9.prototype.forceRelay = function () {
    return this._manualFailover("turn_relay");
  };

  /** Manual switch back onto the (STUN) P2P path. Emits rtc.failover. */
  MediaP2pHudV9.prototype.retryP2p = function () {
    return this._manualFailover("p2p_stun");
  };

  MediaP2pHudV9.prototype._pipelineMsg = function (extras) {
    extras = extras || {};
    var bitrate = num(extras.bitrateKbps);
    if (bitrate == null) bitrate = num(this.bitrateKbps);
    if (bitrate == null || bitrate < 0) bitrate = 8000;
    bitrate = Math.round(Math.min(bitrate, 1000000));
    var fps = num(extras.fps);
    if (fps == null || fps < 0) fps = 60;
    fps = Math.min(fps, 1000);
    var msg = {
      v: 1,
      type: "media.pipeline.switch",
      roomId: this.roomId || "default-room",
      codec: this.codec,
      encoderVendor: this.codec === "tile" ? "tile" : this.encoderVendor || "software",
      chroma: this.chroma,
      bitDepth: this.bitDepth,
      bitrateKbps: bitrate,
      fps: fps,
      zeroLatency: true,
    };
    var kia = num(extras.keyframeIntervalSec);
    if (kia != null && kia >= 0.01 && kia <= 3600) msg.keyframeIntervalSec = kia;
    return msg;
  };

  /**
   * Hot-switch the media pipeline. Accepts wire codecs ("h265") or labels
   * ("H.265"). Emits a protocol-valid media.pipeline.switch.
   */
  MediaP2pHudV9.prototype.switchCodec = function (codecInput, extras) {
    var codec = normalizeCodec(codecInput);
    if (!codec) return null;
    extras = extras || {};
    this.codec = codec;
    var vendor = normalizeEncoderVendor(extras.encoderVendor || extras.vendor);
    if (codec === "tile") {
      this.encoderVendor = "tile";
    } else if (vendor) {
      this.encoderVendor = vendor;
    } else if (this.encoderVendor === "tile") {
      this.encoderVendor = this._vendorForCodec(codec) || "software";
    } else {
      var derived = this._vendorForCodec(codec);
      if (derived) this.encoderVendor = derived;
    }
    var chroma = normalizeChroma(extras.chroma);
    if (chroma != null) this.chroma = chroma;
    var depth = normalizeBitDepth(extras.bitDepth);
    if (depth != null) {
      this.bitDepth = depth;
      this.hdrEnabled = depth === 10;
    }
    var msg = this._pipelineMsg(extras);
    this._renderCodec();
    this._send(msg);
    return msg;
  };

  /** Alias matching the UI affordance name. */
  MediaP2pHudV9.prototype.selectCodec = function (codecInput, extras) {
    return this.switchCodec(codecInput, extras);
  };

  MediaP2pHudV9.prototype.setEncoderVendor = function (vendorInput, extras) {
    var vendor = normalizeEncoderVendor(vendorInput);
    if (!vendor) return null;
    this.encoderVendor = vendor;
    var msg = this._pipelineMsg(extras);
    this._renderCodec();
    this._send(msg);
    return msg;
  };

  MediaP2pHudV9.prototype.setChroma = function (chromaInput, extras) {
    var chroma = normalizeChroma(chromaInput);
    if (chroma == null) return null;
    this.chroma = chroma;
    var msg = this._pipelineMsg(extras);
    this._renderCodec();
    this._send(msg);
    return msg;
  };

  MediaP2pHudV9.prototype.setBitDepth = function (bitDepthInput, extras) {
    var depth = normalizeBitDepth(bitDepthInput);
    if (depth == null) return null;
    this.bitDepth = depth;
    this.hdrEnabled = depth === 10;
    if (this.hdrEnabled && this.hdrTransfer === "sdr") this.hdrTransfer = "pq_hdr10";
    if (!this.hdrEnabled) this.hdrTransfer = "sdr";
    var msg = this._pipelineMsg(extras);
    this._renderCodec();
    this._send(msg);
    return msg;
  };

  /**
   * Toggle 10-bit HDR. Enabling selects 10-bit + pq_hdr10/bt2020; disabling
   * returns to 8-bit SDR + sdr/bt709. Emits media.hdr.config AND
   * media.pipeline.switch (both protocol-valid).
   */
  MediaP2pHudV9.prototype.setHdrEnabled = function (enabled, extras) {
    extras = extras || {};
    this.hdrEnabled = !!enabled;
    if (this.hdrEnabled) {
      this.bitDepth = 10;
      this.hdrTransfer = inSet(HDR_TRANSFERS, extras.transfer) ? extras.transfer : "pq_hdr10";
      if (this.hdrTransfer === "sdr") this.hdrTransfer = "pq_hdr10";
      this.hdrPrimaries = inSet(COLOR_PRIMARIES, extras.colorPrimaries) ? extras.colorPrimaries : "bt2020";
    } else {
      this.bitDepth = 8;
      this.hdrTransfer = "sdr";
      this.hdrPrimaries = "bt709";
    }
    var hdrMsg = {
      v: 1,
      type: "media.hdr.config",
      roomId: this.roomId || "default-room",
      enabled: this.hdrEnabled,
      transfer: this.hdrTransfer,
      colorPrimaries: this.hdrPrimaries,
      tonemapFallback: true,
    };
    var maxCll = num(extras.maxCll);
    if (maxCll != null && maxCll >= 0 && maxCll <= 100000) hdrMsg.maxCll = maxCll;
    var maxFall = num(extras.maxFall);
    if (maxFall != null && maxFall >= 0 && maxFall <= 100000) hdrMsg.maxFall = maxFall;
    var pipeMsg = this._pipelineMsg(extras);
    this._renderCodec();
    this._send(hdrMsg);
    this._send(pipeMsg);
    return hdrMsg;
  };

  MediaP2pHudV9.prototype.toggleHdr = function (extras) {
    return this.setHdrEnabled(!this.hdrEnabled, extras);
  };

  /* ------------------------------ state ------------------------------ */

  MediaP2pHudV9.prototype.getState = function () {
    return {
      roomId: this.roomId,
      deviceId: this.deviceId,
      rtcState: this.rtcState,
      activePath: this.activePath,
      pathLabel: pathLabelFor(this.activePath),
      natType: this.natType,
      natLabel: natLabelFor(this.natType),
      selectedPair: this.selectedPair ? {
        localType: this.selectedPair.localType,
        remoteType: this.selectedPair.remoteType,
        protocol: this.selectedPair.protocol,
        rttMs: this.selectedPair.rttMs,
      } : null,
      failoverCount: this.failoverCount,
      rttMs: this.rttMs,
      jitterMs: this.jitterMs,
      lossPct: this.lossPct,
      bitrateKbps: this.bitrateKbps,
      candidateType: this.candidateType,
      codec: this.codec,
      codecLabel: codecLabelFor(this.codec),
      encoderVendor: this.encoderVendor,
      chroma: this.chroma,
      chromaLabel: chromaLabelFor(this.chroma),
      bitDepth: this.bitDepth,
      hdrEnabled: this.hdrEnabled,
      hdrTransfer: this.hdrTransfer,
      hdrPrimaries: this.hdrPrimaries,
      encoders: this.encoders.slice(),
      decoders: this.decoders.slice(),
      hwPlatform: this.hwPlatform,
      hwCheckedAt: this.hwCheckedAt,
      g2g: this.g2g ? {
        seq: this.g2g.seq,
        captureMs: this.g2g.captureMs,
        encodeMs: this.g2g.encodeMs,
        packetizeMs: this.g2g.packetizeMs,
        networkMs: this.g2g.networkMs,
        dejitterMs: this.g2g.dejitterMs,
        decodeMs: this.g2g.decodeMs,
        renderMs: this.g2g.renderMs,
        e2eeMs: this.g2g.e2eeMs,
        totalMs: this.g2g.totalMs,
        timestamp: this.g2g.timestamp,
        tier: this.g2gTier,
        sla: classifyG2g(this.g2g.totalMs),
      } : null,
      g2gTier: this.g2gTier,
      service: this.service ? {
        installed: this.service.installed,
        running: this.service.running,
        serviceManager: this.service.serviceManager,
        autoStart: this.service.autoStart,
        version: this.service.version,
        uptimeSec: this.service.uptimeSec,
        tone: serviceTone(this.service),
        label: serviceLabel(this.service),
      } : null,
      driverStatus: this.driverStatus ? {
        platform: this.driverStatus.platform,
        captureBackend: this.driverStatus.captureBackend,
        inputBackend: this.driverStatus.inputBackend,
        audioBackend: this.driverStatus.audioBackend,
        displayBackend: this.driverStatus.displayBackend,
        drivers: this.driverStatus.drivers.map(function (d) {
          return { name: d.name, kind: d.kind, available: d.available, version: d.version, detail: d.detail };
        }),
      } : null,
      permissions: this.permissions ? {
        platform: this.permissions.platform,
        screenRecording: this.permissions.screenRecording,
        accessibility: this.permissions.accessibility,
        microphone: this.permissions.microphone,
        inputDevice: this.permissions.inputDevice,
        remediation: this.permissions.remediation.slice(),
        tips: this._remediationTips(),
      } : null,
    };
  };

  MediaP2pHudV9.prototype.destroy = function () {
    if (this.containerEl) clear(this.containerEl);
    this.rootEl = null;
    this.containerEl = null;
    this.pathBadgeEl = null;
    this.codecBtns = {};
    this.chromaBtns = {};
    this.segmentEls = {};
    this.legendValueEls = {};
  };

  /* Aliases for integrators/tests */
  MediaP2pHudV9.prototype.onMessage = MediaP2pHudV9.prototype.handleMessage;
  MediaP2pHudV9.prototype.applyMessage = MediaP2pHudV9.prototype.handleMessage;
  MediaP2pHudV9.prototype.update = MediaP2pHudV9.prototype.handleMessage;

  /* ------------------------------------------------------------------ */
  /* Public API                                                          */
  /* ------------------------------------------------------------------ */

  var api = {
    MediaP2pHudV9: MediaP2pHudV9,
    MediaP2PHudV9: MediaP2pHudV9,
    ACTIVE_PATHS: ACTIVE_PATHS,
    PATH_LABELS: PATH_LABELS,
    PATH_TONES: PATH_TONES,
    NAT_TYPES: NAT_TYPES,
    NAT_LABELS: NAT_LABELS,
    PIPELINE_CODECS: PIPELINE_CODECS,
    CODEC_LABELS: CODEC_LABELS,
    ENCODER_VENDORS: ENCODER_VENDORS,
    CHROMAS: CHROMAS,
    BIT_DEPTHS: BIT_DEPTHS,
    HDR_TRANSFERS: HDR_TRANSFERS,
    COLOR_PRIMARIES: COLOR_PRIMARIES,
    PERMISSION_STATUSES: PERMISSION_STATUSES,
    PERMISSION_LABELS: PERMISSION_LABELS,
    PERMISSION_KEYS: PERMISSION_KEYS,
    G2G_STAGES: G2G_STAGES,
    SLA_LAN_MS: SLA_LAN_MS,
    SLA_WAN_MS: SLA_WAN_MS,
    pathLabelFor: pathLabelFor,
    pathToneFor: pathToneFor,
    natLabelFor: natLabelFor,
    normalizeActivePath: normalizeActivePath,
    normalizeNatType: normalizeNatType,
    normalizeCodec: normalizeCodec,
    codecLabelFor: codecLabelFor,
    normalizeEncoderVendor: normalizeEncoderVendor,
    normalizeChroma: normalizeChroma,
    chromaLabelFor: chromaLabelFor,
    normalizeBitDepth: normalizeBitDepth,
    normalizePermissionStatus: normalizePermissionStatus,
    permissionTone: permissionTone,
    permissionLabel: permissionLabel,
    serviceTone: serviceTone,
    serviceLabel: serviceLabel,
    classifyG2g: classifyG2g,
    g2gTierFor: g2gTierFor,
    formatMs: formatMs,
    formatPct: formatPct,
    formatUptime: formatUptime,
  };
  api.default = api;

  return api;
});
