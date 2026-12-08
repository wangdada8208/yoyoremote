/* YoYoRemote controller — v7 in-session collaboration toolkit.
 *
 * Zero bundler, classic browser script. Exposes window.YoYoCollab (also CJS export):
 *   - SessionChatPanel  in-session chat: send/receive with msgId dedup,
 *                       ring-capped history (200), unread badge while collapsed,
 *                       strictly textContent rendering (XSS safe).
 *   - ClipboardHistory  multi-entry clipboard log for text/image/file payloads:
 *                       consecutive dedup by sha256/text, newest first, capped,
 *                       click-to-resend hook.
 *
 * Every mount point is optional: missing elements are skipped silently.
 */
(function (root) {
  "use strict";

  function docOf(opts) {
    if (opts && opts.doc) return opts.doc;
    return typeof document !== "undefined" ? document : null;
  }

  function nowMs() {
    return Date.now();
  }

  var MSG_SEQ = 0;

  function genMsgId() {
    MSG_SEQ += 1;
    var rand = Math.floor(Math.random() * 0x100000000).toString(36);
    return "m" + nowMs().toString(36) + "-" + MSG_SEQ.toString(36) + "-" + rand;
  }

  // ---------------------------------------------------------------------------
  // SessionChatPanel — in-session collaboration chat.
  // ---------------------------------------------------------------------------

  function SessionChatPanel(opts) {
    var o = opts || {};
    this.doc = docOf(o);
    this.listEl = o.listEl || null;
    this.inputEl = o.inputEl || null;
    this.sendBtnEl = o.sendBtnEl || null;
    this.badgeEl = o.badgeEl || null;
    this.selfName = o.selfName || "anonymous";
    this.hooks = o.hooks || {};

    this.messages = []; // ring-capped history, oldest first
    this.msgIdSet = new Set();
    this.unreadCount = 0;
    this.open = o.open !== false; // panels start open by default
    this.maxMessages = 200;
    this.maxLength = 2000;

    var self = this;
    this._onClick = function () {
      self.sendMessage(self.inputEl ? self.inputEl.value : "");
    };
    if (this.sendBtnEl && typeof this.sendBtnEl.addEventListener === "function") {
      this.sendBtnEl.addEventListener("click", this._onClick);
    }
    if (this.open) this._renderBadge();
  }

  SessionChatPanel.prototype.setOpen = function (on) {
    this.open = !!on;
    if (this.open) {
      this.unreadCount = 0;
    }
    this._renderBadge();
  };

  SessionChatPanel.prototype.sendMessage = function (text) {
    if (typeof text !== "string") return null;
    var trimmed = text.trim();
    if (!trimmed || trimmed.length > 2000) return null;

    var msgId = genMsgId();
    var msg = {
      msgId: msgId,
      sender: this.selfName,
      text: trimmed,
      timestampMs: nowMs(),
      local: true,
    };

    this._append(msg);
    if (this.hooks.sendChat) {
      this.hooks.sendChat({
        msgId: msgId,
        sender: this.selfName,
        text: trimmed,
        timestampMs: msg.timestampMs,
      });
    }
    if (this.inputEl && "value" in this.inputEl) this.inputEl.value = "";
    return msgId;
  };

  SessionChatPanel.prototype.receiveMessage = function (msg) {
    if (!msg || typeof msg !== "object") return null;
    var msgId = msg.msgId != null ? String(msg.msgId) : null;
    if (!msgId || this.msgIdSet.has(msgId)) return null; // dedup by msgId

    var incoming = {
      msgId: msgId,
      sender: msg.sender != null ? String(msg.sender) : "peer",
      text: msg.text != null ? String(msg.text) : "",
      timestampMs: msg.timestampMs != null ? msg.timestampMs : nowMs(),
      local: false,
    };

    this._append(incoming);
    if (!this.open) {
      this.unreadCount += 1;
      this._renderBadge();
    }
    return incoming;
  };

  SessionChatPanel.prototype._append = function (msg) {
    this.messages.push(msg);
    this.msgIdSet.add(msg.msgId);
    while (this.messages.length > this.maxMessages) {
      var dropped = this.messages.shift();
      if (dropped) this.msgIdSet.delete(dropped.msgId);
    }
    this._renderItem(msg);
  };

  SessionChatPanel.prototype.getMessages = function () {
    return this.messages.slice();
  };

  SessionChatPanel.prototype.render = function () {
    if (!this.listEl || typeof this.listEl.replaceChildren !== "function") return;
    this.listEl.replaceChildren();
    var self = this;
    this.messages.forEach(function (msg) {
      self._renderItem(msg);
    });
  };

  SessionChatPanel.prototype._renderItem = function (msg) {
    if (!this.listEl) return;
    var doc = this.doc || this.listEl.ownerDocument;
    if (!doc || typeof doc.createElement !== "function") return;
    var li = doc.createElement("li");
    li.className = "y7-collab-msg" + (msg.local ? " y7-collab-msg-local" : "");
    li.setAttribute("data-msg-id", msg.msgId);
    var meta = doc.createElement("span");
    meta.className = "y7-collab-msg-meta";
    meta.textContent = msg.sender;
    var body = doc.createElement("span");
    body.className = "y7-collab-msg-text";
    body.textContent = msg.text; // textContent only — never innerHTML (XSS safe)
    li.appendChild(meta);
    li.appendChild(body);
    if (typeof this.listEl.appendChild === "function") {
      this.listEl.appendChild(li);
    }
  };

  SessionChatPanel.prototype._renderBadge = function () {
    if (!this.badgeEl) return;
    if (!this.open && this.unreadCount > 0) {
      this.badgeEl.textContent = String(this.unreadCount);
      this.badgeEl.removeAttribute("hidden");
    } else {
      this.badgeEl.textContent = "";
      this.badgeEl.setAttribute("hidden", "");
    }
  };

  SessionChatPanel.prototype.destroy = function () {
    if (this.sendBtnEl && this._onClick && typeof this.sendBtnEl.removeEventListener === "function") {
      this.sendBtnEl.removeEventListener("click", this._onClick);
    }
    this._onClick = null;
  };

  // ---------------------------------------------------------------------------
  // ClipboardHistory — multi-entry clipboard log (text/image/file).
  // ---------------------------------------------------------------------------

  function ClipboardHistory(opts) {
    var o = opts || {};
    this.doc = docOf(o);
    this.listEl = o.listEl || null;
    this.hooks = o.hooks || {};
    this.maxEntries = typeof o.maxEntries === "number" && o.maxEntries > 0 ? o.maxEntries : 20;
    this.entries = []; // newest first
  }

  ClipboardHistory.prototype._entryKey = function (entry) {
    if (!entry) return null;
    if (entry.kind === "file") {
      var names = (entry.files || [])
        .map(function (f) { return (f && f.name) + ":" + (f && f.size); })
        .join("|");
      return "file:" + names;
    }
    if (entry.sha256) return entry.kind + ":" + entry.sha256;
    if (entry.kind === "text" && entry.text != null) return "text:" + entry.text;
    if (entry.kind === "image" && entry.base64 != null) return "image:" + entry.base64;
    return null;
  };

  ClipboardHistory.prototype.push = function (entry) {
    if (!entry || typeof entry !== "object") return null;
    if (entry.kind !== "text" && entry.kind !== "image" && entry.kind !== "file") return null;

    // Dedup consecutive identical entries (by sha256, else by text/base64/file sig).
    var key = this._entryKey(entry);
    if (key != null && this.entries.length > 0) {
      var prev = this.entries[0];
      if (this._entryKey(prev) === key) return prev;
    }

    var stored = Object.assign({}, entry, { timestampMs: entry.timestampMs != null ? entry.timestampMs : nowMs() });
    this.entries.unshift(stored);
    while (this.entries.length > this.maxEntries) this.entries.pop();
    this._renderItem(stored);
    this._trimDom();
    return stored;
  };

  ClipboardHistory.prototype.clear = function () {
    this.entries = [];
    if (this.listEl && typeof this.listEl.replaceChildren === "function") {
      this.listEl.replaceChildren();
    } else if (this.listEl) {
      this.listEl.textContent = "";
    }
  };

  ClipboardHistory.prototype.getEntries = function () {
    return this.entries.slice();
  };

  ClipboardHistory.prototype._renderItem = function (entry) {
    if (!this.listEl) return;
    var doc = this.doc || this.listEl.ownerDocument;
    if (!doc || typeof doc.createElement !== "function") return;
    var li = doc.createElement("li");
    li.className = "y7-clip-item y7-clip-" + entry.kind;
    var label;
    if (entry.kind === "text") {
      label = String(entry.text != null ? entry.text : "").slice(0, 80);
    } else if (entry.kind === "image") {
      label = "image " + (entry.mime || "unknown") + (entry.sha256 ? " " + entry.sha256.slice(0, 8) : "");
    } else {
      label = (entry.files || [])
        .map(function (f) { return f.name; })
        .join(", ") || "file";
    }
    li.textContent = label; // textContent only — XSS safe
    var self = this;
    if (typeof li.addEventListener === "function") {
      li.addEventListener("click", function () {
        if (self.hooks.onResend) self.hooks.onResend(entry);
      });
    }
    if (typeof this.listEl.insertBefore === "function" && this.listEl.firstChild) {
      this.listEl.insertBefore(li, this.listEl.firstChild);
    } else if (typeof this.listEl.appendChild === "function") {
      this.listEl.appendChild(li);
    }
  };

  ClipboardHistory.prototype._trimDom = function () {
    if (!this.listEl || typeof this.listEl.children === "undefined") return;
    var kids = this.listEl.children;
    while (kids && kids.length > this.maxEntries) {
      this.listEl.removeChild(kids[kids.length - 1]);
    }
  };

  var api = {
    SessionChatPanel: SessionChatPanel,
    ClipboardHistory: ClipboardHistory,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.YoYoCollab = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);