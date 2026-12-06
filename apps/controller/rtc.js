/* YoYoRemote controller — WebRTC P2P DataChannel transport with seamless
 * WebSocket relay fallback (flat v:1 YRP v2 signaling).
 *
 * Exposes window.YoYoRtc (also module.exports under Node). Zero bundler.
 */
(function (root) {
  "use strict";

  var RTC_CONFIG = {
    iceServers: [
      { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
    ],
  };

  function RtcTransport(opts) {
    opts = opts || {};
    this.getSocket = opts.getSocket || function () { return null; };
    this.getRoomId = opts.getRoomId || function () { return null; };
    this.onMedia = opts.onMedia || function () {};
    this.onBadge = opts.onBadge || function () {};

    this.supported = typeof RTCPeerConnection !== "undefined";
    this.pc = null;
    this.channel = null;
    this.p2pActive = false;
    this.e2ee = false;
    this.destroyed = false;
  }

  RtcTransport.prototype.handleSignal = function (msg) {
    if (!msg || typeof msg.type !== "string" || msg.type.indexOf("rtc.") !== 0) return false;
    var room = this.getRoomId();
    if (msg.roomId && room && msg.roomId !== room) return true;

    if (msg.type === "rtc.state") {
      this._markP2p(msg.transport === "p2p" && msg.state === "connected");
      return true;
    }
    if (!this.supported || this.destroyed) return true;

    switch (msg.type) {
      case "rtc.answer":
        if (this.pc && msg.sdp) {
          this.pc.setRemoteDescription({ type: "answer", sdp: msg.sdp }).catch(function () {});
        }
        break;
      case "rtc.offer":
        this._acceptOffer(msg);
        break;
      case "rtc.ice":
        if (this.pc && msg.candidate) {
          this.pc
            .addIceCandidate({
              candidate: msg.candidate,
              sdpMid: msg.sdpMid !== undefined ? msg.sdpMid : null,
              sdpMLineIndex: msg.sdpMLineIndex !== undefined ? msg.sdpMLineIndex : null,
            })
            .catch(function () {});
        }
        break;
    }
    return true;
  };

  RtcTransport.prototype.start = function (roomId) {
    this.onBadge({ transport: "relay", e2ee: this.e2ee });
    if (!this.supported || this.destroyed) return;
    this.close();
    var self = this;
    try {
      this.pc = new RTCPeerConnection(RTC_CONFIG);
    } catch (e) {
      return;
    }
    this.pc.onicecandidate = function (e) {
      if (e.candidate) {
        self.send({
          type: "rtc.ice",
          roomId: roomId,
          candidate: e.candidate.candidate,
          sdpMid: e.candidate.sdpMid || null,
          sdpMLineIndex: e.candidate.sdpMLineIndex != null ? e.candidate.sdpMLineIndex : null,
        });
      }
    };
    this.pc.onconnectionstatechange = function () {
      var st = self.pc && self.pc.connectionState;
      if (st === "connected") self._markP2p(true);
      else if (st === "failed" || st === "closed" || st === "disconnected") self._markP2p(false);
    };
    this.channel = this.pc.createDataChannel("media", { ordered: true });
    this.channel.binaryType = "arraybuffer";
    this.channel.onopen = function () { self._markP2p(true); };
    this.channel.onclose = function () { self._markP2p(false); };
    this.channel.onmessage = function (ev) { self.onMedia(ev.data); };

    var pc = this.pc;
    pc.createOffer()
      .then(function (offer) { return pc.setLocalDescription(offer); })
      .then(function () {
        if (self.pc === pc && pc.localDescription) {
          self.send({ type: "rtc.offer", roomId: roomId, sdp: pc.localDescription.sdp });
        }
      })
      .catch(function () {});
  };

  RtcTransport.prototype.send = function (msg) {
    var ws = this.getSocket();
    if (!ws || ws.readyState !== 1) return false;
    var roomId = msg.roomId !== undefined ? msg.roomId : this.getRoomId();
    var payload = { v: 1, roomId: roomId };
    for (var k in msg) {
      if (Object.prototype.hasOwnProperty.call(msg, k)) payload[k] = msg[k];
    }
    ws.send(JSON.stringify(payload));
    return true;
  };

  RtcTransport.prototype._acceptOffer = function (msg) {
    if (!msg.sdp) return;
    var self = this;
    if (!this.pc) {
      try { this.pc = new RTCPeerConnection(RTC_CONFIG); } catch (e) { return; }
      this.pc.onicecandidate = function (e) {
        if (e.candidate) {
          self.send({
            type: "rtc.ice",
            roomId: msg.roomId,
            candidate: e.candidate.candidate,
            sdpMid: e.candidate.sdpMid || null,
            sdpMLineIndex: e.candidate.sdpMLineIndex != null ? e.candidate.sdpMLineIndex : null,
          });
        }
      };
      this.pc.ondatachannel = function (ev) {
        self.channel = ev.channel;
        self.channel.binaryType = "arraybuffer";
        self.channel.onopen = function () { self._markP2p(true); };
        self.channel.onclose = function () { self._markP2p(false); };
        self.channel.onmessage = function (e) { self.onMedia(e.data); };
      };
    }
    var pc = this.pc;
    pc.setRemoteDescription({ type: "offer", sdp: msg.sdp })
      .then(function () { return pc.createAnswer(); })
      .then(function (ans) { return pc.setLocalDescription(ans); })
      .then(function () {
        if (self.pc === pc && pc.localDescription) {
          self.send({ type: "rtc.answer", roomId: msg.roomId, sdp: pc.localDescription.sdp });
        }
      })
      .catch(function () {});
  };

  RtcTransport.prototype._markP2p = function (active) {
    this.p2pActive = !!active;
    this.onBadge({ transport: this.p2pActive ? "p2p" : "relay", e2ee: this.e2ee });
  };

  RtcTransport.prototype.setE2ee = function (on) {
    this.e2ee = !!on;
    this.onBadge({ transport: this.p2pActive ? "p2p" : "relay", e2ee: this.e2ee });
  };

  RtcTransport.prototype.close = function () {
    try { if (this.channel) this.channel.close(); } catch (e) {}
    try { if (this.pc) this.pc.close(); } catch (e) {}
    this.pc = null;
    this.channel = null;
    this.p2pActive = false;
    this.onBadge({ transport: "relay", e2ee: this.e2ee });
  };

  RtcTransport.prototype.destroy = function () {
    this.destroyed = true;
    this.close();
  };

  var api = { RtcTransport: RtcTransport, RTC_CONFIG: RTC_CONFIG };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.YoYoRtc = api;
})(typeof window !== "undefined" ? window : globalThis);
