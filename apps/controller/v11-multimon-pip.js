/* YoYoRemote controller — v11 Multi-Monitor Popout / PiP / Canvas Drop & Rich Paste
 *
 * Zero bundler — classic <script> UMD: exposes
 * `window.YoYoMultiMonPipV11` and, when present, `module.exports`
 * (CJS). No ES-module syntax anywhere in this file, so it parses
 * cleanly as a classic script, under Node `vm`, and when required
 * from CommonJS. Do NOT add module syntax here.
 *
 * Pieces:
 *   - `MultiMonitorPopoutManagerV11` manages the remote monitor list
 *     (`screens[]`) and three view modes (`single`, `multi`,
 *     `super_screen`). `popoutMonitor(screenId)` opens an independent
 *     popout window via `window.open` and synchronizes frames/input/
 *     teardown over `BroadcastChannel("yoyo-multimon-" + roomId)`.
 *     A secondary (popout) window cannot itself clone/popout another
 *     window (`secondary_cannot_clone` guard), and popouts are cleaned
 *     up automatically when the owning tab closes
 *     (`beforeunload`/`pagehide`). Also owns single-window capture:
 *     `requestWindowList()` / `selectWindowCapture(windowId)` /
 *     `exitWindowCapture()` emitting `session.window.list` /
 *     `session.window.capture`.
 *   - `PictureInPictureControllerV11` enters real browser PiP via
 *     `canvas.captureStream(30)` -> hidden `<video muted playsinline>`
 *     -> `video.requestPictureInPicture()`, with a Floating Mini-Window
 *     Fallback (draggable, resizable, pin-on-top, opacity 0.3-1.0)
 *     used when real PiP is unavailable. The pre-PiP geometry snapshot
 *     is restored on exit.
 *   - `CanvasDropAndRichPasteV11` attaches `dragover`/`drop` on the
 *     remote canvas container: normalized `(targetX, targetY, screenId)`
 *     coordinates, a drop-zone overlay, `file.ole_drop` metadata plus
 *     parallel chunked upload callbacks (`chunkSize = 256*1024`) with
 *     live progress toasts. Its `paste` listener implements Rich
 *     Clipboard Paste: `image/png`/`image/webp` blobs emit
 *     `clip.format_list` + chunked base64 `clip.block`; `text/plain`
 *     emits the `clip.text_change` fast-path. SHA-256 / content-hash
 *     dedup suppresses echo loops.
 *
 * Everything degrades to safe no-ops without the platform APIs
 * (headless Node, DOM-only hosts); every environment touchpoint
 * (window.open, BroadcastChannel, document, crypto) is injectable
 * via opts so the whole engine is unit-testable without a browser.
 */
(function (root) {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* Constants                                                          */
  /* ------------------------------------------------------------------ */

  var VIEW_MODES = ["single", "multi", "super_screen"];
  var DEFAULT_CHUNK_SIZE = 256 * 1024;
  var DEFAULT_PIP_FPS = 30;
  var DEFAULT_MINI_WIDTH = 320;
  var DEFAULT_MINI_HEIGHT = 180;
  var MINI_OPACITY_MIN = 0.3;
  var MINI_OPACITY_MAX = 1.0;
  var RICH_IMAGE_TYPES = ["image/png", "image/webp"];
  var BROADCAST_PREFIX = "yoyo-multimon-";

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                      */
  /* ------------------------------------------------------------------ */

  function lookupGlobal(name) {
    try {
      if (typeof globalThis !== "undefined" && globalThis[name] !== undefined) return globalThis[name];
    } catch (e) { /* non-browser sandbox */ }
    try {
      if (root && root[name] !== undefined) return root[name];
    } catch (e) { /* detached root */ }
    return null;
  }

  function isFiniteNumber(v) {
    return typeof v === "number" && Number.isFinite(v);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function clamp01(v) {
    if (!isFiniteNumber(v)) return 0;
    return clamp(v, 0, 1);
  }

  function roundTo(v, places) {
    var f = Math.pow(10, places);
    var r = Math.round(v * f) / f;
    return r === 0 ? 0 : r; /* normalize -0 */
  }

  function safeCall(fn, a1, a2) {
    if (typeof fn !== "function") return true;
    try {
      fn(a1, a2);
      return true;
    } catch (e) {
      return false;
    }
  }

  function toUint8Array(data) {
    if (data === null || data === undefined) return new Uint8Array(0);
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (typeof data === "string") {
      var out = new Uint8Array(data.length);
      for (var i = 0; i < data.length; i++) out[i] = data.charCodeAt(i) & 0xff;
      return out;
    }
    if (Array.isArray(data)) return Uint8Array.from(data);
    return new Uint8Array(0);
  }

  /**
   * Synchronous FNV-1a content hash (hex). Used as the always-available
   * dedup key; `sha256Hex` below upgrades to real SHA-256 when
   * `crypto.subtle` exists. Both are pure functions of the bytes, so
   * echo suppression works identically for local + remote content.
   */
  function fastHash(data) {
    var bytes = toUint8Array(data);
    var h1 = 0x811c9dc5;
    var h2 = 0x01000193 ^ bytes.length;
    for (var i = 0; i < bytes.length; i++) {
      h1 ^= bytes[i];
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ bytes[i], 0x811c9dc5) >>> 0;
    }
    function hex(n) {
      var s = (n >>> 0).toString(16);
      while (s.length < 8) s = "0" + s;
      return s;
    }
    return "fnv1a-" + hex(h1) + hex(h2) + "-" + bytes.length;
  }

  function contentKeyForString(s) {
    return fastHash(typeof s === "string" ? s : String(s === null || s === undefined ? "" : s));
  }

  function contentKeyForBytes(data) {
    return fastHash(data);
  }

  /**
   * Real SHA-256 hex when WebCrypto is available (async), otherwise
   * the synchronous content key. Never rejects.
   */
  function sha256Hex(data, cryptoObj) {
    var subtle = null;
    try {
      var c = cryptoObj || lookupGlobal("crypto");
      if (c && c.subtle && typeof c.subtle.digest === "function") subtle = c.subtle;
    } catch (e) { /* no crypto */ }
    var bytes = toUint8Array(data);
    if (!subtle) return Promise.resolve(fastHash(bytes));
    var copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return subtle.digest("SHA-256", copy).then(function (buf) {
      var arr = new Uint8Array(buf);
      var out = "";
      for (var i = 0; i < arr.length; i++) {
        var h = arr[i].toString(16);
        if (h.length < 2) h = "0" + h;
        out += h;
      }
      return out;
    }).catch(function () {
      return fastHash(bytes);
    });
  }

  function bytesToBase64(data) {
    var bytes = toUint8Array(data);
    try {
      if (typeof Buffer !== "undefined" && Buffer && typeof Buffer.from === "function") {
        return Buffer.from(bytes).toString("base64");
      }
    } catch (e) { /* fall through */ }
    try {
      if (typeof btoa === "function") {
        var bin = "";
        for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin);
      }
    } catch (e) { /* fall through */ }
    return "";
  }

  function base64ToBytes(b64) {
    var s = typeof b64 === "string" ? b64 : "";
    try {
      if (typeof Buffer !== "undefined" && Buffer && typeof Buffer.from === "function") {
        return new Uint8Array(Buffer.from(s, "base64"));
      }
    } catch (e) { /* fall through */ }
    try {
      if (typeof atob === "function") {
        var bin = atob(s);
        var out = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
        return out;
      }
    } catch (e) { /* fall through */ }
    return new Uint8Array(0);
  }

  /** Chunk plan for a byte count: [{index,start,end,length}]. */
  function sliceRangeList(size, chunkSize) {
    var total = isFiniteNumber(size) && size > 0 ? Math.floor(size) : 0;
    var cs = isFiniteNumber(chunkSize) && chunkSize > 0 ? Math.floor(chunkSize) : DEFAULT_CHUNK_SIZE;
    if (total === 0) return [{ index: 0, start: 0, end: 0, length: 0 }];
    var out = [];
    var idx = 0;
    for (var start = 0; start < total; start += cs) {
      var end = Math.min(total, start + cs);
      out.push({ index: idx, start: start, end: end, length: end - start });
      idx++;
    }
    return out;
  }

  /**
   * Normalized drop coordinates: client point relative to a rect,
   * clamped to [0,1] on both axes. Returns {targetX,targetY}.
   */
  function normalizeDropCoords(clientX, clientY, rect) {
    var r = rect && typeof rect === "object" ? rect : { left: 0, top: 0, width: 1, height: 1 };
    var left = isFiniteNumber(r.left) ? r.left : isFiniteNumber(r.x) ? r.x : 0;
    var top = isFiniteNumber(r.top) ? r.top : isFiniteNumber(r.y) ? r.y : 0;
    var w = isFiniteNumber(r.width) && r.width > 0 ? r.width : 1;
    var h = isFiniteNumber(r.height) && r.height > 0 ? r.height : 1;
    var cx = isFiniteNumber(clientX) ? clientX : left;
    var cy = isFiniteNumber(clientY) ? clientY : top;
    return {
      targetX: roundTo(clamp01((cx - left) / w), 6),
      targetY: roundTo(clamp01((cy - top) / h), 6),
    };
  }

  function defaultNow() {
    if (typeof performance !== "undefined" && performance && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }

  function resolveCallable(opts, names) {
    for (var i = 0; i < names.length; i++) {
      if (opts && typeof opts[names[i]] === "function") return opts[names[i]];
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* MultiMonitorPopoutManagerV11                                       */
  /* ------------------------------------------------------------------ */

  function normalizeScreen(raw, idx) {
    var s = raw && typeof raw === "object" ? raw : {};
    var screenId = s.screenId !== undefined && s.screenId !== null ? s.screenId
      : s.id !== undefined && s.id !== null ? s.id
      : s.screen_id !== undefined && s.screen_id !== null ? s.screen_id
      : "screen-" + idx;
    var width = isFiniteNumber(s.width) ? s.width
      : s.resolution && isFiniteNumber(s.resolution.width) ? s.resolution.width
      : s.rect && isFiniteNumber(s.rect.w) ? s.rect.w : 0;
    var height = isFiniteNumber(s.height) ? s.height
      : s.resolution && isFiniteNumber(s.resolution.height) ? s.resolution.height
      : s.rect && isFiniteNumber(s.rect.h) ? s.rect.h : 0;
    var rect = s.rect && typeof s.rect === "object" ? {
      x: isFiniteNumber(s.rect.x) ? s.rect.x : 0,
      y: isFiniteNumber(s.rect.y) ? s.rect.y : 0,
      w: isFiniteNumber(s.rect.w) ? s.rect.w : width,
      h: isFiniteNumber(s.rect.h) ? s.rect.h : height,
    } : { x: 0, y: 0, w: width, h: height };
    return {
      screenId: screenId,
      id: screenId,
      label: typeof s.label === "string" ? s.label
        : typeof s.display_name === "string" ? s.display_name
        : typeof s.displayName === "string" ? s.displayName
        : "Screen " + (idx + 1),
      kind: s.kind === "virtual" || s.type === "virtual" ? "virtual" : "physical",
      rect: rect,
      width: width,
      height: height,
      rotation: s.rotation === "portrait" || s.orientation === "portrait" ? "portrait" : "landscape",
      dpiScale: isFiniteNumber(s.dpiScale) && s.dpiScale > 0 ? s.dpiScale
        : isFiniteNumber(s.dpi_scale) && s.dpi_scale > 0 ? s.dpi_scale : 1,
      primary: !!s.primary || !!s.is_primary || !!s.isPrimary,
    };
  }

  /**
   * Multi-monitor topology + popout + window-capture manager.
   *
   * opts:
   *   roomId              session room, stamps msgs + channel name.
   *   send / onSend / onMessage
   *                       fn(msg) outbound callback (assignable props
   *                       `send`, `onSend`); `onEvent` receives local
   *                       lifecycle events (popout opened/closed/...).
   *   windowOpen / open   fn(url,target,features)->window-like|null.
   *                       Default: global `window.open`.
   *   windowObj / window  window-like object (open + addEventListener
   *                       for beforeunload cleanup).
   *   broadcastChannelFactory / BroadcastChannelCtor
   *                       fn(name)->channel; default global
   *                       `BroadcastChannel`. Channel name is exactly
   *                       `"yoyo-multimon-" + roomId`.
   *   isSecondary / role  true / "secondary" marks THIS instance as a
   *                       popout window: `popoutMonitor` is then blocked
   *                       by the secondary-cannot-clone guard.
   *   popoutUrl           url passed to window.open (default "").
   *   now                 clock injection.
   */
  function MultiMonitorPopoutManagerV11(opts) {
    var options = opts || {};
    this.roomId = typeof options.roomId === "string" ? options.roomId : "";
    this.send = resolveCallable(options, ["onSend", "send", "onMessage"]);
    this.onSend = this.send;
    this.onEvent = typeof options.onEvent === "function" ? options.onEvent : null;
    this.onPopout = typeof options.onPopout === "function" ? options.onPopout : null;
    this._now = typeof options.now === "function" ? options.now : defaultNow;

    this._windowOpen = resolveCallable(options, ["windowOpen", "open", "openFn"]) ||
      (function () {
        try {
          var w = lookupGlobal("window");
          if (w && typeof w.open === "function") {
            return function (url, target, features) { return w.open(url, target, features); };
          }
        } catch (e) { /* no window */ }
        return null;
      })();
    this._windowObj = options.windowObj || options.window || lookupGlobal("window") || null;
    this._channelFactory = typeof options.broadcastChannelFactory === "function"
      ? options.broadcastChannelFactory
      : typeof options.BroadcastChannelCtor === "function"
        ? function (name) { return new options.BroadcastChannelCtor(name); }
        : (function () {
            try {
              var Ctor = lookupGlobal("BroadcastChannel");
              if (typeof Ctor === "function") {
                return function (name) { return new Ctor(name); };
              }
            } catch (e) { /* no BroadcastChannel */ }
            return null;
          })();

    this.isSecondary = options.isSecondary === true || options.role === "secondary" || options.secondary === true;
    this.role = this.isSecondary ? "secondary" : (typeof options.role === "string" ? options.role : "primary");
    this.popoutUrl = typeof options.popoutUrl === "string" ? options.popoutUrl : "";
    this._desktopShell = options.desktopShell
      || (this._windowObj && this._windowObj.yoyoDesktopShell)
      || lookupGlobal("yoyoDesktopShell")
      || null;
    this._unsubDesktopPopoutClosed = null;

    this.screens = [];
    this._byId = new Map();
    this.viewMode = "single";
    this.activeScreenId = null;
    this.previousScreenId = null;

    this._popouts = new Map(); /* screenId -> {screenId, win, url, openedAtMs} */
    this._channel = null;
    this._boundChannelMessage = null;
    this._boundCloseCleanup = null;
    this._destroyed = false;

    this.windows = []; /* known capturable windows (host-pushed) */
    this.captureWindowId = null;
    this.captureMode = "desktop";

    this.popoutsOpened = 0;
    this.popoutsClosed = 0;
    this.cloneBlocked = 0;
    this.framesBroadcast = 0;
    this.inputsBroadcast = 0;
    this.messagesReceived = 0;
    this.errors = 0;

    var self = this;
    this._boundChannelMessage = function (ev) {
      var msg = ev && typeof ev === "object" && "data" in ev ? ev.data : ev;
      self.handleChannelMessage(msg);
    };
    if (this._channelFactory) this._openChannel();
    this._attachCloseCleanup();
    this._attachDesktopShellListeners();
  }

  MultiMonitorPopoutManagerV11.prototype._attachDesktopShellListeners = function () {
    var shell = this._desktopShell;
    if (!shell || typeof shell.onMonitorPopoutClosed !== "function" || this._unsubDesktopPopoutClosed) return false;
    var self = this;
    try {
      this._unsubDesktopPopoutClosed = shell.onMonitorPopoutClosed(function (info) {
        if (!info || typeof info !== "object") return;
        var targetKey = null;
        if (info.screenId && self._popouts.has(String(info.screenId))) {
          targetKey = String(info.screenId);
        } else if (info.displayId) {
          self._popouts.forEach(function (p, k) {
            if (!targetKey && p && String(p.displayId) === String(info.displayId)) targetKey = k;
          });
        }
        if (!targetKey) return;
        var popout = self._popouts.get(targetKey);
        self._popouts.delete(targetKey);
        self.popoutsClosed++;
        if (popout && popout.win) popout.win.closed = true;
        self._postChannel({
          v: 1, type: "multimon.popout_closed", roomId: self.roomId,
          screenId: popout ? popout.screenId : targetKey, timestampMs: self._now(),
        });
        self._fireEvent({ type: "popout.closed", screenId: popout ? popout.screenId : targetKey, native: true });
      });
      return true;
    } catch (e) {
      return false;
    }
  };

  MultiMonitorPopoutManagerV11.prototype._buildDefaultPopoutUrl = function (screen) {
    var base = "/index.html";
    try {
      var loc = this._windowObj && this._windowObj.location;
      if (loc && typeof loc.href === "string" && loc.href && loc.href !== "about:blank") {
        var parsed = new URL(loc.href);
        parsed.searchParams.set("popout", "1");
        parsed.searchParams.set("screenId", String(screen.screenId));
        if (this.roomId) parsed.searchParams.set("roomId", String(this.roomId));
        return parsed.toString();
      }
    } catch (e) { /* fall back to relative viewer route */ }
    var qs = "?popout=1&screenId=" + encodeURIComponent(String(screen.screenId));
    if (this.roomId) qs += "&roomId=" + encodeURIComponent(String(this.roomId));
    return base + qs;
  };

  MultiMonitorPopoutManagerV11.prototype._channelName = function () {
    return BROADCAST_PREFIX + this.roomId;
  };

  MultiMonitorPopoutManagerV11.prototype._openChannel = function () {
    if (this._channel || !this._channelFactory) return this._channel;
    try {
      this._channel = this._channelFactory(this._channelName());
    } catch (e) {
      this.errors++;
      this._channel = null;
      return null;
    }
    var ch = this._channel;
    if (ch) {
      try {
        if (typeof ch.addEventListener === "function") ch.addEventListener("message", this._boundChannelMessage);
        else ch.onmessage = this._boundChannelMessage;
      } catch (e) { /* fake channel quirks */ }
    }
    return this._channel;
  };

  MultiMonitorPopoutManagerV11.prototype._postChannel = function (msg) {
    if (!this._channel) this._openChannel();
    if (this._channel && typeof this._channel.postMessage === "function") {
      try {
        this._channel.postMessage(msg);
        return true;
      } catch (e) {
        this.errors++;
      }
    }
    return false;
  };

  MultiMonitorPopoutManagerV11.prototype._emit = function (msg) {
    this.messagesReceived = this.messagesReceived; /* no-op clarity */
    if (!safeCall(this.send, msg)) this.errors++;
    return msg;
  };

  MultiMonitorPopoutManagerV11.prototype._fireEvent = function (evt) {
    safeCall(this.onEvent, evt);
    safeCall(this.onPopout, evt);
    return evt;
  };

  /**
   * Replace the monitor list. Accepts a bare array or a
   * `screen.list`-shaped object `{screens:[...], primaryId}`.
   * View mode auto-derives: 0-1 screens -> `single`, >1 -> `multi`
   * (unless already `super_screen`, which is preserved while >1).
   * Returns the normalized screens.
   */
  MultiMonitorPopoutManagerV11.prototype.setScreens = function (input) {
    var list = [];
    var primaryId;
    if (Array.isArray(input)) list = input;
    else if (input && typeof input === "object") {
      if (Array.isArray(input.screens)) list = input.screens;
      primaryId = input.primaryId !== undefined ? input.primaryId : input.primary_id;
    }
    this.screens = list.map(function (raw, i) { return normalizeScreen(raw, i); });
    this._byId = new Map();
    var self = this;
    this.screens.forEach(function (s) { self._byId.set(String(s.screenId), s); });
    if (primaryId !== undefined && primaryId !== null) {
      this.activeScreenId = primaryId;
    } else if (this.activeScreenId === null || !this._byId.has(String(this.activeScreenId))) {
      var primary = null;
      for (var i = 0; i < this.screens.length; i++) {
        if (this.screens[i].primary) { primary = this.screens[i]; break; }
      }
      this.activeScreenId = primary ? primary.screenId
        : this.screens.length ? this.screens[0].screenId : null;
    }
    if (this.viewMode !== "super_screen") {
      this.viewMode = this.screens.length > 1 ? "multi" : "single";
    } else if (this.screens.length <= 1) {
      this.viewMode = "single";
    }
    return this.screens.slice();
  };
  MultiMonitorPopoutManagerV11.prototype.applyScreenList = MultiMonitorPopoutManagerV11.prototype.setScreens;
  MultiMonitorPopoutManagerV11.prototype.applyScreens = MultiMonitorPopoutManagerV11.prototype.setScreens;

  MultiMonitorPopoutManagerV11.prototype.listScreens = function () {
    return this.screens.slice();
  };

  MultiMonitorPopoutManagerV11.prototype.getScreen = function (screenId) {
    if (screenId === null || screenId === undefined) return null;
    return this._byId.get(String(screenId)) || null;
  };

  MultiMonitorPopoutManagerV11.prototype.hasScreen = function (screenId) {
    return !!this.getScreen(screenId);
  };

  /**
   * Set the presentation mode: `single` | `multi` | `super_screen`.
   * Unknown modes are rejected (returns false, mode unchanged).
   */
  MultiMonitorPopoutManagerV11.prototype.setViewMode = function (mode) {
    if (VIEW_MODES.indexOf(mode) === -1) return false;
    this.viewMode = mode;
    this._emit({
      v: 1, type: "screen.view_mode", roomId: this.roomId,
      mode: mode, viewMode: mode, activeScreenId: this.activeScreenId,
      screenIds: this.screens.map(function (s) { return s.screenId; }),
      timestampMs: this._now(),
    });
    return true;
  };
  MultiMonitorPopoutManagerV11.prototype.setMode = MultiMonitorPopoutManagerV11.prototype.setViewMode;

  /**
   * Switch the active monitor (multi-tab behavior). Validates like the
   * observed `screen_switch` surface: unknown ids are rejected.
   * Returns true on success.
   */
  MultiMonitorPopoutManagerV11.prototype.switchScreen = function (screenId) {
    var screen = this.getScreen(screenId);
    if (!screen) {
      this._fireEvent({ type: "screen.switch_rejected", reason: "invalid_screen", screenId: screenId });
      return false;
    }
    this.previousScreenId = this.activeScreenId;
    this.activeScreenId = screen.screenId;
    if (this.screens.length > 1 && this.viewMode === "single") this.viewMode = "multi";
    this._emit({
      v: 1, type: "screen.switch", roomId: this.roomId,
      screenId: screen.screenId, activeScreenId: screen.screenId,
      previousScreenId: this.previousScreenId, timestampMs: this._now(),
    });
    return true;
  };

  /**
   * Pointer mapping for one screen, following the per-screen Rect +
   * independent-axis scale shape: host logical coords from a local
   * point given source/rendered frame sizes and crop offset.
   * Returns null until a rendered frame exists (pending state).
   */
  MultiMonitorPopoutManagerV11.prototype.mapPointer = function (screenId, localX, localY, frame) {
    var screen = this.getScreen(screenId);
    if (!screen || !frame || typeof frame !== "object") return null;
    var srcW = frame.sourceWidth, srcH = frame.sourceHeight;
    var viewW = frame.viewWidth, viewH = frame.viewHeight;
    if (!(srcW > 0) || !(srcH > 0) || !(viewW > 0) || !(viewH > 0)) return null;
    var cropX = isFiniteNumber(frame.cropX) ? frame.cropX : 0;
    var cropY = isFiniteNumber(frame.cropY) ? frame.cropY : 0;
    var offX = isFiniteNumber(frame.offsetX) ? frame.offsetX : 0;
    var offY = isFiniteNumber(frame.offsetY) ? frame.offsetY : 0;
    var hx = screen.rect.x + cropX + ((isFiniteNumber(localX) ? localX : 0) - offX) * (srcW / viewW);
    var hy = screen.rect.y + cropY + ((isFiniteNumber(localY) ? localY : 0) - offY) * (srcH / viewH);
    return {
      screenId: screen.screenId,
      x: roundTo(hx, 2), y: roundTo(hy, 2),
      dpiScale: screen.dpiScale,
    };
  };

  /* -- popouts ------------------------------------------------------- */

  /**
   * Open an independent popout window for `screenId`.
   * Guard: a secondary window cannot clone (observed
   * `secondary window cannot create child window`) — returns
   * `{ok:false, reason:"secondary_cannot_clone"}` without calling
   * `window.open`. Blocked popups (null return) degrade to
   * `{ok:false, reason:"window_open_blocked"}`. Re-popout of an open
   * screen focuses the existing window instead of duplicating it.
   */
  MultiMonitorPopoutManagerV11.prototype.popoutMonitor = function (screenId, popoutOpts) {
    var screen = this.getScreen(screenId);
    if (!screen) {
      this._fireEvent({ type: "popout.rejected", reason: "invalid_screen", screenId: screenId });
      return { ok: false, reason: "invalid_screen", screenId: screenId };
    }
    if (this.isSecondary || this.role === "secondary") {
      this.cloneBlocked++;
      this._fireEvent({ type: "popout.blocked", reason: "secondary_cannot_clone", screenId: screen.screenId });
      return { ok: false, reason: "secondary_cannot_clone", screenId: screen.screenId };
    }
    var existing = this._popouts.get(String(screen.screenId));
    if (existing && existing.win && !existing.win.closed) {
      try { if (typeof existing.win.focus === "function") existing.win.focus(); } catch (e) { /* ignore */ }
      return { ok: true, reason: "already_open", screenId: screen.screenId, popout: existing };
    }
    var opts = popoutOpts && typeof popoutOpts === "object" ? popoutOpts : {};
    var width = screen.width > 0 ? screen.width : 960;
    var height = screen.height > 0 ? screen.height : 540;
    var shell = this._desktopShell;
    if (shell && typeof shell.openMonitorPopout === "function") {
      var self = this;
      var req = {
        screenId: String(screen.screenId),
        roomId: this.roomId ? String(this.roomId) : undefined,
        width: width,
        height: height,
      };
      if (opts.displayId !== undefined && opts.displayId !== null) req.displayId = String(opts.displayId);
      if (opts.displayIndex !== undefined && opts.displayIndex !== null) req.displayIndex = opts.displayIndex;
      if (opts.mode !== undefined) req.mode = opts.mode;
      var nativeWin = {
        closed: false,
        focus: function () {
          try {
            var focusReq = { screenId: String(screen.screenId), roomId: req.roomId };
            if (popout.displayId) focusReq.displayId = popout.displayId;
            shell.openMonitorPopout(focusReq);
          } catch (e) { /* ignore */ }
        },
        close: function () {
          if (nativeWin.closed) return;
          nativeWin.closed = true;
          if (typeof shell.closeMonitorPopout === "function") {
            try {
              var closeReq = { screenId: String(screen.screenId) };
              if (popout.displayId) closeReq.displayId = popout.displayId;
              shell.closeMonitorPopout(closeReq);
            } catch (e) { /* ignore */ }
          }
        },
      };
      var popout = {
        screenId: screen.screenId,
        displayId: req.displayId || null,
        win: nativeWin,
        window: nativeWin,
        url: this.popoutUrl || this._buildDefaultPopoutUrl(screen),
        native: true,
        openedAtMs: this._now(),
      };
      this._popouts.set(String(screen.screenId), popout);
      this.popoutsOpened++;
      try {
        var res = shell.openMonitorPopout(req);
        if (res && typeof res.then === "function") {
          res.then(function (info) {
            if (info && info.display && info.display.id !== undefined) {
              popout.displayId = String(info.display.id);
            }
            if (info && typeof info.popoutUrl === "string") {
              popout.url = info.popoutUrl;
            }
          }, function () {
            if (self._popouts.get(String(screen.screenId)) === popout) {
              self._popouts.delete(String(screen.screenId));
            }
            nativeWin.closed = true;
            self.errors++;
            self._fireEvent({ type: "popout.blocked", reason: "desktop_shell_error", screenId: screen.screenId });
          });
        } else if (res && res.display && res.display.id !== undefined) {
          popout.displayId = String(res.display.id);
        }
      } catch (e) {
        this._popouts.delete(String(screen.screenId));
        nativeWin.closed = true;
        this.errors++;
        this._fireEvent({ type: "popout.blocked", reason: "desktop_shell_error", screenId: screen.screenId });
        return { ok: false, reason: "desktop_shell_error", screenId: screen.screenId };
      }
      this._postChannel({
        v: 1, type: "multimon.popout_opened", roomId: this.roomId,
        screenId: screen.screenId, native: true, timestampMs: this._now(),
      });
      this._fireEvent({ type: "popout.opened", screenId: screen.screenId, native: true, popout: popout });
      return { ok: true, screenId: screen.screenId, native: true, popout: popout };
    }
    if (!this._windowOpen) {
      this._fireEvent({ type: "popout.blocked", reason: "window_open_unavailable", screenId: screen.screenId });
      return { ok: false, reason: "window_open_unavailable", screenId: screen.screenId };
    }
    var url = this.popoutUrl || this._buildDefaultPopoutUrl(screen);
    var features = "popup=yes,width=" + width + ",height=" + height;
    var win = null;
    try {
      win = this._windowOpen(url, "_blank", features);
    } catch (e) {
      this.errors++;
      return { ok: false, reason: "window_open_blocked", screenId: screen.screenId };
    }
    if (!win) {
      this._fireEvent({ type: "popout.blocked", reason: "window_open_blocked", screenId: screen.screenId });
      return { ok: false, reason: "window_open_blocked", screenId: screen.screenId };
    }
    var webPopout = {
      screenId: screen.screenId, win: win, window: win, url: url,
      features: features, openedAtMs: this._now(),
    };
    this._popouts.set(String(screen.screenId), webPopout);
    this.popoutsOpened++;
    this._postChannel({
      v: 1, type: "multimon.popout_opened", roomId: this.roomId,
      screenId: screen.screenId, timestampMs: this._now(),
    });
    this._fireEvent({ type: "popout.opened", screenId: screen.screenId, popout: webPopout });
    return { ok: true, screenId: screen.screenId, popout: webPopout };
  };
  MultiMonitorPopoutManagerV11.prototype.detachScreen = MultiMonitorPopoutManagerV11.prototype.popoutMonitor;
  MultiMonitorPopoutManagerV11.prototype.popout = MultiMonitorPopoutManagerV11.prototype.popoutMonitor;

  MultiMonitorPopoutManagerV11.prototype.getPopout = function (screenId) {
    return this._popouts.get(String(screenId)) || null;
  };

  MultiMonitorPopoutManagerV11.prototype.listPopouts = function () {
    var out = [];
    this._popouts.forEach(function (p) { out.push(p); });
    return out;
  };

  MultiMonitorPopoutManagerV11.prototype.closePopout = function (screenId) {
    var key = String(screenId);
    var popout = this._popouts.get(key);
    if (!popout) return false;
    this._popouts.delete(key);
    this.popoutsClosed++;
    try {
      if (popout.win && typeof popout.win.close === "function") popout.win.close();
    } catch (e) { this.errors++; }
    this._postChannel({
      v: 1, type: "multimon.popout_closed", roomId: this.roomId,
      screenId: popout.screenId, timestampMs: this._now(),
    });
    this._fireEvent({ type: "popout.closed", screenId: popout.screenId });
    return true;
  };

  MultiMonitorPopoutManagerV11.prototype.closeAllPopouts = function () {
    var ids = [];
    this._popouts.forEach(function (_p, k) { ids.push(k); });
    var n = 0;
    for (var i = 0; i < ids.length; i++) if (this.closePopout(ids[i])) n++;
    return n;
  };

  /**
   * Broadcast one frame heartbeat/meta to popouts + primary tabs.
   * Frame bytes themselves travel the media path; this carries the
   * sync metadata (screen, size, seq) popouts need to stay aligned.
   */
  MultiMonitorPopoutManagerV11.prototype.broadcastFrame = function (screenId, frameMeta) {
    var meta = frameMeta && typeof frameMeta === "object" ? frameMeta : {};
    var msg = {
      v: 1, type: "multimon.frame", roomId: this.roomId,
      screenId: screenId,
      width: isFiniteNumber(meta.width) ? meta.width : null,
      height: isFiniteNumber(meta.height) ? meta.height : null,
      seq: isFiniteNumber(meta.seq) ? meta.seq : null,
      timestampMs: isFiniteNumber(meta.timestampMs) ? meta.timestampMs : this._now(),
    };
    this.framesBroadcast++;
    this._postChannel(msg);
    return msg;
  };

  /** Broadcast one input event targeted at a screen. */
  MultiMonitorPopoutManagerV11.prototype.broadcastInput = function (screenId, input) {
    var inp = input && typeof input === "object" ? input : {};
    var msg = {
      v: 1, type: "multimon.input", roomId: this.roomId,
      screenId: screenId, input: inp, timestampMs: this._now(),
    };
    /* hoist common fields for receivers that read them flat */
    if (inp.kind !== undefined) msg.kind = inp.kind;
    if (inp.x !== undefined) msg.x = inp.x;
    if (inp.y !== undefined) msg.y = inp.y;
    this.inputsBroadcast++;
    this._postChannel(msg);
    return msg;
  };

  /**
   * Handle one BroadcastChannel message: frames/inputs are forwarded
   * to `onEvent`, teardown closes the matching popout (and drops the
   * channel listener state), popout_opened/closed lifecycle events
   * fire. Returns the (normalized) message or null.
   */
  MultiMonitorPopoutManagerV11.prototype.handleChannelMessage = function (raw) {
    var msg = raw && typeof raw === "object" ? raw : null;
    if (!msg || typeof msg.type !== "string") return null;
    this.messagesReceived++;
    if (msg.type === "multimon.teardown") {
      if (msg.screenId !== undefined && msg.screenId !== null) {
        var p = this._popouts.get(String(msg.screenId));
        if (p) {
          this._popouts.delete(String(msg.screenId));
          this.popoutsClosed++;
        }
      } else {
        this.popoutsClosed += this._popouts.size;
        this._popouts.clear();
      }
      this._fireEvent({ type: "multimon.teardown", screenId: msg.screenId, message: msg });
      return msg;
    }
    if (msg.type === "multimon.popout_closed") {
      this._popouts.delete(String(msg.screenId));
      this._fireEvent({ type: "popout.closed", screenId: msg.screenId, message: msg });
      return msg;
    }
    this._fireEvent({ type: msg.type, screenId: msg.screenId, message: msg });
    return msg;
  };
  MultiMonitorPopoutManagerV11.prototype.handleBroadcast = MultiMonitorPopoutManagerV11.prototype.handleChannelMessage;

  MultiMonitorPopoutManagerV11.prototype.channelName = function () {
    return this._channelName();
  };

  MultiMonitorPopoutManagerV11.prototype._attachCloseCleanup = function () {
    var target = this._windowObj;
    if (!target || typeof target.addEventListener !== "function" || this._boundCloseCleanup) return false;
    var self = this;
    this._boundCloseCleanup = function () { self.teardown(); };
    try { target.addEventListener("beforeunload", this._boundCloseCleanup); } catch (e) { return false; }
    try { target.addEventListener("pagehide", this._boundCloseCleanup); } catch (e) { /* ignore */ }
    return true;
  };

  /* -- single-window capture ----------------------------------------- */

  /**
   * Ask the host for its capturable top-level window list.
   * Emits `{type:"session.window.list", roomId}`.
   */
  MultiMonitorPopoutManagerV11.prototype.requestWindowList = function () {
    var msg = { v: 1, type: "session.window.list", roomId: this.roomId, timestampMs: this._now() };
    this._emit(msg);
    return msg;
  };

  /**
   * Store a host-pushed window list (`{windows:[...]}` or a bare
   * array). Entries normalize to `{windowId,id,title,exe,pid,rect}`.
   */
  MultiMonitorPopoutManagerV11.prototype.handleWindowList = function (input) {
    var list = Array.isArray(input) ? input
      : input && Array.isArray(input.windows) ? input.windows : [];
    this.windows = list.map(function (w, i) {
      var o = w && typeof w === "object" ? w : {};
      var windowId = o.windowId !== undefined ? o.windowId
        : o.id !== undefined ? o.id
        : o.ref !== undefined ? o.ref : "window-" + i;
      return {
        windowId: windowId, id: windowId,
        title: typeof o.title === "string" ? o.title : "",
        exe: typeof o.exe === "string" ? o.exe : typeof o.process_name === "string" ? o.process_name : "",
        pid: isFiniteNumber(o.pid) ? o.pid : null,
        rect: o.rect && typeof o.rect === "object" ? o.rect : null,
      };
    });
    this._fireEvent({ type: "session.window.list_received", windows: this.windows });
    return this.windows.slice();
  };

  MultiMonitorPopoutManagerV11.prototype.listWindows = function () {
    return this.windows.slice();
  };

  MultiMonitorPopoutManagerV11.prototype.getWindow = function (windowId) {
    for (var i = 0; i < this.windows.length; i++) {
      if (String(this.windows[i].windowId) === String(windowId)) return this.windows[i];
    }
    return null;
  };

  /**
   * Capture one host window instead of a whole screen. Emits
   * `{type:"session.window.capture", windowId, mode:"window"}`.
   * When a window list is known, unknown ids are rejected
   * (`{ok:false, reason:"window_not_found"}`, nothing emitted).
   */
  MultiMonitorPopoutManagerV11.prototype.selectWindowCapture = function (windowId) {
    if (windowId === null || windowId === undefined || windowId === "") {
      return { ok: false, reason: "invalid_window", windowId: windowId };
    }
    if (this.windows.length > 0 && !this.getWindow(windowId)) {
      this._fireEvent({ type: "session.window.capture_rejected", reason: "window_not_found", windowId: windowId });
      return { ok: false, reason: "window_not_found", windowId: windowId };
    }
    this.captureWindowId = windowId;
    this.captureMode = "window";
    var win = this.getWindow(windowId);
    var msg = {
      v: 1, type: "session.window.capture", roomId: this.roomId,
      windowId: windowId, mode: "window", captureMode: "window",
      screenId: this.activeScreenId, title: win ? win.title : "",
      timestampMs: this._now(),
    };
    this._emit(msg);
    return { ok: true, windowId: windowId, message: msg };
  };

  /**
   * Leave window capture, falling back to desktop capture.
   * Emits `session.window.capture` with `windowId:null, mode:"desktop"`.
   */
  MultiMonitorPopoutManagerV11.prototype.exitWindowCapture = function () {
    var prev = this.captureWindowId;
    this.captureWindowId = null;
    this.captureMode = "desktop";
    var msg = {
      v: 1, type: "session.window.capture", roomId: this.roomId,
      windowId: null, mode: "desktop", captureMode: "desktop", exited: true,
      previousWindowId: prev, screenId: this.activeScreenId,
      timestampMs: this._now(),
    };
    this._emit(msg);
    return { ok: true, previousWindowId: prev, message: msg };
  };

  /** Tear down: broadcast teardown, close popouts + channel, detach
   *  the tab-close listener. Idempotent; also the `beforeunload`
   *  cleanup path so closing the primary tab never orphans popouts. */
  MultiMonitorPopoutManagerV11.prototype.teardown = function () {
    if (this._destroyed) return false;
    this._destroyed = true;
    this._postChannel({
      v: 1, type: "multimon.teardown", roomId: this.roomId, timestampMs: this._now(),
    });
    this.closeAllPopouts();
    if (typeof this._unsubDesktopPopoutClosed === "function") {
      try { this._unsubDesktopPopoutClosed(); } catch (e) { /* ignore */ }
      this._unsubDesktopPopoutClosed = null;
    }
    if (this._channel) {
      try {
        if (typeof this._channel.removeEventListener === "function" && this._boundChannelMessage) {
          this._channel.removeEventListener("message", this._boundChannelMessage);
        }
      } catch (e) { /* ignore */ }
      try {
        if (typeof this._channel.close === "function") this._channel.close();
      } catch (e) { this.errors++; }
      this._channel = null;
    }
    var target = this._windowObj;
    if (target && typeof target.removeEventListener === "function" && this._boundCloseCleanup) {
      try { target.removeEventListener("beforeunload", this._boundCloseCleanup); } catch (e) { /* ignore */ }
      try { target.removeEventListener("pagehide", this._boundCloseCleanup); } catch (e) { /* ignore */ }
    }
    this._fireEvent({ type: "multimon.teardown_done" });
    return true;
  };
  MultiMonitorPopoutManagerV11.prototype.destroy = MultiMonitorPopoutManagerV11.prototype.teardown;
  MultiMonitorPopoutManagerV11.prototype.close = MultiMonitorPopoutManagerV11.prototype.teardown;

  MultiMonitorPopoutManagerV11.prototype.getStats = function () {
    return {
      roomId: this.roomId, role: this.role, isSecondary: this.isSecondary,
      screens: this.screens.length, viewMode: this.viewMode,
      activeScreenId: this.activeScreenId, previousScreenId: this.previousScreenId,
      popouts: this._popouts.size, popoutsOpened: this.popoutsOpened,
      popoutsClosed: this.popoutsClosed, cloneBlocked: this.cloneBlocked,
      framesBroadcast: this.framesBroadcast, inputsBroadcast: this.inputsBroadcast,
      messagesReceived: this.messagesReceived, errors: this.errors,
      windows: this.windows.length, captureWindowId: this.captureWindowId,
      captureMode: this.captureMode, channelName: this._channelName(),
      destroyed: this._destroyed,
    };
  };

  /* ------------------------------------------------------------------ */
  /* PictureInPictureControllerV11                                      */
  /* ------------------------------------------------------------------ */

  function normalizeGeometry(g, fallback) {
    var src = g && typeof g === "object" ? g : {};
    var fb = fallback && typeof fallback === "object" ? fallback : {};
    function pick(names, dflt) {
      for (var i = 0; i < names.length; i++) {
        if (isFiniteNumber(src[names[i]])) return src[names[i]];
      }
      return isFiniteNumber(dflt) ? dflt : 0;
    }
    return {
      x: roundTo(pick(["x", "left"], fb.x), 2),
      y: roundTo(pick(["y", "top"], fb.y), 2),
      width: roundTo(pick(["width", "w"], fb.width), 2),
      height: roundTo(pick(["height", "h"], fb.height), 2),
    };
  }

  function geometryIsVisible(g, bounds) {
    if (!g || typeof g !== "object") return false;
    var b = bounds && typeof bounds === "object" ? bounds : { width: 1920, height: 1080 };
    var bw = isFiniteNumber(b.width) && b.width > 0 ? b.width : 1920;
    var bh = isFiniteNumber(b.height) && b.height > 0 ? b.height : 1080;
    return isFiniteNumber(g.x) && isFiniteNumber(g.y) &&
      isFiniteNumber(g.width) && isFiniteNumber(g.height) &&
      g.width > 0 && g.height > 0 &&
      g.x >= 0 && g.y >= 0 && g.x + g.width <= bw && g.y + g.height <= bh;
  }

  /**
   * Browser PiP + floating mini-window fallback.
   *
   * opts:
   *   canvas            remote canvas (needs `captureStream(fps)`).
   *   documentObj/document
   *                     document-like (createElement,
   *                     pictureInPictureEnabled/Element,
   *                     exitPictureInPicture).
   *   createVideo       fn()->video-like; default document.createElement.
   *   container         mount for the mini element / hidden video.
   *   getGeometry       fn()->{x,y,width,height} current host geometry.
   *   applyGeometry / restoreGeometry / setGeometry
   *                     fn(geometry) called to restore the snapshot.
   *   viewport          {width,height} bounds for restore validation
   *                     (default 1920x1080; centered fallback outside).
   *   miniGeometry      initial mini rect (default 320x180 bottom-right-ish).
   *   fps               captureStream fps (default 30).
   *   send/onSend       fn(msg) for `pip.state` messages.
   *   onEvent           fn(evt) local lifecycle events.
   */
  function PictureInPictureControllerV11(opts) {
    var options = opts || {};
    this.canvas = options.canvas || null;
    this._document = options.documentObj || options.document || lookupGlobal("document") || null;
    this._container = options.container || null;
    this._createVideo = typeof options.createVideo === "function" ? options.createVideo : null;
    this._getGeometry = typeof options.getGeometry === "function" ? options.getGeometry : null;
    this._applyGeometry = resolveCallable(options, ["applyGeometry", "restoreGeometry", "setGeometry"]);
    this._viewport = options.viewport && typeof options.viewport === "object"
      ? options.viewport : { width: 1920, height: 1080 };
    this.fps = isFiniteNumber(options.fps) && options.fps > 0 ? options.fps : DEFAULT_PIP_FPS;
    this.send = resolveCallable(options, ["onSend", "send"]);
    this.onSend = this.send;
    this.onEvent = typeof options.onEvent === "function" ? options.onEvent : null;
    this.roomId = typeof options.roomId === "string" ? options.roomId : "";

    this.state = "inline"; /* inline | pip | mini */
    this._savedGeometry = null;
    this.miniGeometry = normalizeGeometry(options.miniGeometry, {
      x: 24, y: 24, width: DEFAULT_MINI_WIDTH, height: DEFAULT_MINI_HEIGHT,
    });
    if (!(this.miniGeometry.width > 0)) this.miniGeometry.width = DEFAULT_MINI_WIDTH;
    if (!(this.miniGeometry.height > 0)) this.miniGeometry.height = DEFAULT_MINI_HEIGHT;
    this.opacity = 1;
    this.pinned = true;
    this._miniEl = null;
    this._videoEl = null;
    this._stream = null;

    this.pipEntered = 0;
    this.pipExited = 0;
    this.miniEntered = 0;
    this.miniExited = 0;
    this.fallbacks = 0;
    this.errors = 0;
  }

  Object.defineProperty(PictureInPictureControllerV11.prototype, "isInPictureInPicture", {
    enumerable: true,
    get: function () { return this.state === "pip"; },
  });
  Object.defineProperty(PictureInPictureControllerV11.prototype, "isMini", {
    enumerable: true,
    get: function () { return this.state === "mini"; },
  });

  PictureInPictureControllerV11.prototype._emitState = function () {
    var msg = {
      v: 1, type: "pip.state", roomId: this.roomId, state: this.state,
      mode: this.state, opacity: this.opacity, pinned: this.pinned,
      geometry: stateCopy(this.miniGeometry),
    };
    safeCall(this.send, msg);
    safeCall(this.onEvent, { type: "pip.state", state: this.state, message: msg });
    return msg;
  };

  function stateCopy(g) {
    return g ? { x: g.x, y: g.y, width: g.width, height: g.height } : null;
  }

  PictureInPictureControllerV11.prototype.snapshotGeometry = function () {
    var current = null;
    if (this._getGeometry) {
      try { current = this._getGeometry(); } catch (e) { this.errors++; }
    }
    if (!current && this._miniEl && this._miniEl.style) {
      current = {
        x: parseFloat(this._miniEl.style.left) || 0,
        y: parseFloat(this._miniEl.style.top) || 0,
        width: parseFloat(this._miniEl.style.width) || 0,
        height: parseFloat(this._miniEl.style.height) || 0,
      };
    }
    this._savedGeometry = current ? normalizeGeometry(current, this.miniGeometry) : stateCopy(this.miniGeometry);
    return stateCopy(this._savedGeometry);
  };

  /**
   * Restore the snapshot taken on enter. If the saved rect is no
   * longer fully inside the viewport (monitor unplugged), fall back
   * to a centered rect. Returns the geometry actually applied.
   */
  PictureInPictureControllerV11.prototype.restoreGeometry = function () {
    var target = this._savedGeometry ? stateCopy(this._savedGeometry) : stateCopy(this.miniGeometry);
    if (!geometryIsVisible(target, this._viewport)) {
      var vw = isFiniteNumber(this._viewport.width) && this._viewport.width > 0 ? this._viewport.width : 1920;
      var vh = isFiniteNumber(this._viewport.height) && this._viewport.height > 0 ? this._viewport.height : 1080;
      var w = Math.min(target.width > 0 ? target.width : DEFAULT_MINI_WIDTH, vw);
      var h = Math.min(target.height > 0 ? target.height : DEFAULT_MINI_HEIGHT, vh);
      target = {
        x: roundTo(Math.max(0, (vw - w) / 2), 2), y: roundTo(Math.max(0, (vh - h) / 2), 2),
        width: w, height: h,
      };
    }
    if (this._applyGeometry) safeCall(this._applyGeometry, target);
    return target;
  };
  PictureInPictureControllerV11.prototype.applySavedGeometry = PictureInPictureControllerV11.prototype.restoreGeometry;

  PictureInPictureControllerV11.prototype.canUseRealPip = function () {
    var doc = this._document;
    if (!this.canvas || typeof this.canvas.captureStream !== "function") return false;
    if (!doc) return false;
    if (doc.pictureInPictureEnabled === false) return false;
    return typeof doc.createElement === "function" || typeof this._createVideo === "function";
  };

  PictureInPictureControllerV11.prototype._makeVideo = function () {
    if (this._createVideo) return this._createVideo();
    if (this._document && typeof this._document.createElement === "function") {
      return this._document.createElement("video");
    }
    return null;
  };

  /**
   * Enter real browser PiP: `canvas.captureStream(30)` -> hidden
   * muted/playsinline video -> `video.requestPictureInPicture()`.
   * Resolves `{ok:true, mode:"pip"}` or, when PiP is unavailable /
   * rejects, falls back to the mini window
   * (`{ok:true, mode:"mini", reason}`).
   */
  PictureInPictureControllerV11.prototype.enterPictureInPicture = function () {
    var self = this;
    if (this.state === "pip") return Promise.resolve({ ok: true, mode: "pip", already: true });
    if (!this.canUseRealPip()) {
      this.fallbacks++;
      return Promise.resolve(this.enterMiniWindow("pip_unavailable"));
    }
    this.snapshotGeometry();
    var stream = null;
    try {
      stream = this.canvas.captureStream(this.fps);
    } catch (e) {
      this.errors++;
      this.fallbacks++;
      return Promise.resolve(this.enterMiniWindow("capture_stream_failed"));
    }
    var video = this._makeVideo();
    if (!video || typeof video.requestPictureInPicture !== "function") {
      this.fallbacks++;
      return Promise.resolve(this.enterMiniWindow("pip_unavailable"));
    }
    this._stream = stream;
    this._videoEl = video;
    video.muted = true;
    try { video.playsInline = true; } catch (e) { /* readonly fakes */ }
    try { video.setAttribute && video.setAttribute("playsinline", ""); } catch (e) { /* ignore */ }
    try { video.setAttribute && video.setAttribute("muted", ""); } catch (e) { /* ignore */ }
    video.srcObject = stream;
    if (this._container && typeof this._container.appendChild === "function") {
      try { this._container.appendChild(video); } catch (e) { /* ignore */ }
    }
    var playResult = null;
    if (typeof video.play === "function") {
      try { playResult = video.play(); } catch (e) { playResult = null; }
    }
    var proceed = function () {
      var req;
      try {
        req = video.requestPictureInPicture();
      } catch (e) {
        self.errors++;
        self.fallbacks++;
        return self.enterMiniWindow("request_pip_failed");
      }
      return Promise.resolve(req).then(function () {
        self.state = "pip";
        self.pipEntered++;
        self._emitState();
        return { ok: true, mode: "pip" };
      }).catch(function () {
        self.errors++;
        self.fallbacks++;
        return self.enterMiniWindow("request_pip_failed");
      });
    };
    if (playResult && typeof playResult.then === "function") {
      return playResult.then(proceed, proceed);
    }
    return Promise.resolve(proceed());
  };

  /** Exit real PiP (or mini fallback), restoring saved geometry. */
  PictureInPictureControllerV11.prototype.exitPictureInPicture = function () {
    var self = this;
    if (this.state === "mini") return Promise.resolve(this.exitMiniWindow());
    if (this.state !== "pip") {
      return Promise.resolve({ ok: true, mode: "inline", already: true, geometry: this.restoreGeometry() });
    }
    var done = function () {
      self.state = "inline";
      self.pipExited++;
      var geometry = self.restoreGeometry();
      self._cleanupVideo();
      self._emitState();
      return { ok: true, mode: "inline", geometry: geometry };
    };
    var doc = this._document;
    var exitFn = doc && typeof doc.exitPictureInPicture === "function" ? doc.exitPictureInPicture : null;
    var videoEl = this._videoEl;
    if (videoEl && doc && doc.pictureInPictureElement && videoEl === doc.pictureInPictureElement && exitFn) {
      try {
        return Promise.resolve(exitFn.call(doc)).then(done, done);
      } catch (e) { /* fall through */ }
    }
    if (exitFn && doc && doc.pictureInPictureElement) {
      try {
        return Promise.resolve(exitFn.call(doc)).then(done, done);
      } catch (e) { /* fall through */ }
    }
    return Promise.resolve(done());
  };

  PictureInPictureControllerV11.prototype._cleanupVideo = function () {
    var video = this._videoEl;
    if (video) {
      try { video.srcObject = null; } catch (e) { /* ignore */ }
      try {
        if (typeof video.pause === "function") video.pause();
      } catch (e) { /* ignore */ }
      try {
        if (video.parentNode && typeof video.parentNode.removeChild === "function") {
          video.parentNode.removeChild(video);
        }
      } catch (e) { /* ignore */ }
    }
    this._videoEl = null;
    this._stream = null;
  };

  /* -- mini-window fallback ------------------------------------------- */

  PictureInPictureControllerV11.prototype._makeMiniEl = function () {
    if (this._document && typeof this._document.createElement === "function") {
      try { return this._document.createElement("div"); } catch (e) { return null; }
    }
    return null;
  };

  PictureInPictureControllerV11.prototype._applyMiniStyle = function () {
    var el = this._miniEl;
    if (!el || !el.style) return;
    var g = this.miniGeometry;
    el.style.position = "fixed";
    el.style.left = g.x + "px";
    el.style.top = g.y + "px";
    el.style.width = g.width + "px";
    el.style.height = g.height + "px";
    el.style.opacity = String(this.opacity);
    el.style.zIndex = this.pinned ? "2147483647" : "1000";
  };

  /**
   * Enter the floating mini-window fallback. Snapshots current
   * geometry first so exit can restore it. Returns a result object
   * (synchronous; also safe to await).
   */
  PictureInPictureControllerV11.prototype.enterMiniWindow = function (reason) {
    if (this.state === "mini") return { ok: true, mode: "mini", already: true, reason: reason || null };
    if (this.state === "inline") this.snapshotGeometry();
    if (!this._miniEl) {
      this._miniEl = this._makeMiniEl();
      if (this._miniEl && this._container && typeof this._container.appendChild === "function") {
        try { this._container.appendChild(this._miniEl); } catch (e) { /* ignore */ }
      }
    }
    this.state = "mini";
    this.miniEntered++;
    this._applyMiniStyle();
    this._emitState();
    safeCall(this.onEvent, { type: "pip.mini_entered", reason: reason || null });
    return { ok: true, mode: "mini", fallback: true, reason: reason || null, geometry: stateCopy(this.miniGeometry) };
  };
  PictureInPictureControllerV11.prototype.enterMini = PictureInPictureControllerV11.prototype.enterMiniWindow;

  /** Exit mini fallback, restoring the pre-enter geometry snapshot. */
  PictureInPictureControllerV11.prototype.exitMiniWindow = function () {
    if (this.state !== "mini") return { ok: true, mode: "inline", already: true, geometry: this.restoreGeometry() };
    this.state = "inline";
    this.miniExited++;
    var geometry = this.restoreGeometry();
    this._emitState();
    safeCall(this.onEvent, { type: "pip.mini_exited", geometry: geometry });
    return { ok: true, mode: "inline", geometry: geometry };
  };
  PictureInPictureControllerV11.prototype.exitMini = PictureInPictureControllerV11.prototype.exitMiniWindow;

  /**
   * Toggle PiP/mini: inline -> PiP (or mini fallback);
   * pip/mini -> inline with geometry restore.
   */
  PictureInPictureControllerV11.prototype.togglePictureInPicture = function () {
    if (this.state === "inline") return this.enterPictureInPicture();
    if (this.state === "mini") return Promise.resolve(this.exitMiniWindow());
    return this.exitPictureInPicture();
  };
  PictureInPictureControllerV11.prototype.toggle = PictureInPictureControllerV11.prototype.togglePictureInPicture;
  PictureInPictureControllerV11.prototype.enter = PictureInPictureControllerV11.prototype.enterPictureInPicture;

  /** Drag the mini window (also wired to DOM drag when attached). */
  PictureInPictureControllerV11.prototype.moveMini = function (x, y) {
    if (isFiniteNumber(x)) this.miniGeometry.x = roundTo(x, 2);
    if (isFiniteNumber(y)) this.miniGeometry.y = roundTo(y, 2);
    this._applyMiniStyle();
    return stateCopy(this.miniGeometry);
  };
  PictureInPictureControllerV11.prototype.dragMiniTo = PictureInPictureControllerV11.prototype.moveMini;

  /** Resize the mini window; non-positive sizes are ignored. */
  PictureInPictureControllerV11.prototype.resizeMini = function (width, height) {
    if (isFiniteNumber(width) && width > 0) this.miniGeometry.width = roundTo(width, 2);
    if (isFiniteNumber(height) && height > 0) this.miniGeometry.height = roundTo(height, 2);
    this._applyMiniStyle();
    return stateCopy(this.miniGeometry);
  };

  /** Pin/unpin the mini window on top (z-index + flag). */
  PictureInPictureControllerV11.prototype.setPinned = function (pinned) {
    this.pinned = !!pinned;
    this._applyMiniStyle();
    this._emitState();
    return this.pinned;
  };
  PictureInPictureControllerV11.prototype.togglePin = function () {
    return this.setPinned(!this.pinned);
  };

  /** Opacity slider, clamped to the brief range 0.3-1.0. */
  PictureInPictureControllerV11.prototype.setOpacity = function (opacity) {
    if (isFiniteNumber(opacity)) {
      this.opacity = roundTo(clamp(opacity, MINI_OPACITY_MIN, MINI_OPACITY_MAX), 4);
    }
    this._applyMiniStyle();
    return this.opacity;
  };

  PictureInPictureControllerV11.prototype.getMiniGeometry = function () {
    return stateCopy(this.miniGeometry);
  };

  PictureInPictureControllerV11.prototype.getSavedGeometry = function () {
    return stateCopy(this._savedGeometry);
  };

  PictureInPictureControllerV11.prototype.getStats = function () {
    return {
      state: this.state, mode: this.state,
      isInPictureInPicture: this.state === "pip", isMini: this.state === "mini",
      canUseRealPip: this.canUseRealPip(),
      opacity: this.opacity, pinned: this.pinned,
      miniGeometry: stateCopy(this.miniGeometry),
      savedGeometry: stateCopy(this._savedGeometry),
      pipEntered: this.pipEntered, pipExited: this.pipExited,
      miniEntered: this.miniEntered, miniExited: this.miniExited,
      fallbacks: this.fallbacks, errors: this.errors, fps: this.fps,
    };
  };

  /* ------------------------------------------------------------------ */
  /* CanvasDropAndRichPasteV11                                          */
  /* ------------------------------------------------------------------ */

  function fileBytesLength(file) {
    if (!file || typeof file !== "object") return 0;
    if (isFiniteNumber(file.size)) return file.size;
    if (file._bytes && typeof file._bytes.length === "number") return file._bytes.length;
    if (file._data && typeof file._data.length === "number") return file._data.length;
    return 0;
  }

  function fileNameOf(file, idx) {
    if (file && typeof file.name === "string" && file.name) return file.name;
    return "dropped-" + idx;
  }

  /**
   * Read `file[start, end)` as Uint8Array. Supports real File/Blob
   * (`slice().arrayBuffer()`, `arrayBuffer()`), test doubles with
   * `_bytes`, and an injected `readSlice` override (opts-level).
   */
  function readFileSlice(file, start, end, override) {
    if (typeof override === "function") {
      return Promise.resolve(override(file, start, end)).then(toUint8Array);
    }
    var sliceBytes = function (bytes) {
      return bytes.subarray(start, Math.min(end, bytes.length));
    };
    try {
      if (file && file._bytes) return Promise.resolve(sliceBytes(toUint8Array(file._bytes)));
      if (file && typeof file.slice === "function") {
        var part = file.slice(start, end);
        if (part && part._bytes) return Promise.resolve(toUint8Array(part._bytes));
        if (part && typeof part.arrayBuffer === "function") {
          return Promise.resolve(part.arrayBuffer()).then(toUint8Array);
        }
        if (part instanceof Uint8Array) return Promise.resolve(part);
      }
      if (file && typeof file.arrayBuffer === "function") {
        return Promise.resolve(file.arrayBuffer()).then(function (buf) {
          return sliceBytes(toUint8Array(buf));
        });
      }
    } catch (e) { /* fall through */ }
    return Promise.resolve(new Uint8Array(0));
  }

  function readBlobBytes(blob, override) {
    if (blob && blob._bytes) return Promise.resolve(toUint8Array(blob._bytes));
    if (blob && typeof blob.arrayBuffer === "function") {
      return Promise.resolve(blob.arrayBuffer()).then(toUint8Array);
    }
    if (typeof override === "function") {
      return Promise.resolve(override(blob, 0, fileBytesLength(blob) || 0)).then(toUint8Array);
    }
    if (blob instanceof Uint8Array) return Promise.resolve(blob);
    return Promise.resolve(new Uint8Array(0));
  }

  /**
   * Canvas drag-drop + rich paste.
   *
   * opts:
   *   container / target / canvasContainer
   *                     element receiving dragover/drop/paste (fake
   *                     elements with addEventListener + rect work).
   *   screenId          fixed id, or fn()->id (default: active screen
   *                     resolved per event; falls back to null->"").
   *   getScreenId       fn() override for the active screen.
   *   send/onSend       fn(msg) outbound (file.ole_drop, clip.*).
   *   onChunk/onUploadChunk/onFileChunk
   *                     fn(chunk) parallel upload callback; when absent
   *                     chunks go through `send` as `file.chunk`.
   *   onProgress/onToast
   *                     fn({type:"transfer.progress",...}) per chunk.
   *   onDropOverlay     fn(visible) overlay visibility hook.
   *   chunkSize         default 256*1024.
   *   readSlice         fn(file,start,end)->Promise<bytes> override.
   *   cryptoObj         crypto for SHA-256 (default global).
   *   roomId            stamps every message.
   */
  function CanvasDropAndRichPasteV11(opts) {
    var options = opts || {};
    this._target = options.container || options.target || options.canvasContainer || options.element || null;
    this._screenIdOpt = options.getScreenId !== undefined ? options.getScreenId
      : options.screenId !== undefined ? options.screenId : null;
    this.send = resolveCallable(options, ["onSend", "send", "onMessage"]);
    this.onSend = this.send;
    this.onChunk = resolveCallable(options, ["onChunk", "onUploadChunk", "onFileChunk", "onUpload"]);
    this.onUploadChunk = this.onChunk;
    this.onProgress = resolveCallable(options, ["onProgress", "onToast"]);
    this.onToast = this.onProgress;
    this.onEvent = typeof options.onEvent === "function" ? options.onEvent : null;
    this.onDropOverlay = typeof options.onDropOverlay === "function" ? options.onDropOverlay : null;
    this.chunkSize = isFiniteNumber(options.chunkSize) && options.chunkSize > 0
      ? Math.floor(options.chunkSize) : DEFAULT_CHUNK_SIZE;
    this._readSlice = typeof options.readSlice === "function" ? options.readSlice : null;
    this._crypto = options.cryptoObj || options.crypto || null;
    this.roomId = typeof options.roomId === "string" ? options.roomId : "";

    this._overlayEl = null;
    this._bound = null;
    this._attachedTarget = null;
    this.dropOverlayVisible = false;

    this._lastTextKey = null;
    this._lastImageKey = null;
    this._seenKeys = new Map(); /* contentKey -> true (echo guard) */

    this.dropsHandled = 0;
    this.filesDropped = 0;
    this.chunksSent = 0;
    this.bytesSent = 0;
    this.pastesHandled = 0;
    this.textPastes = 0;
    this.imagePastes = 0;
    this.deduped = 0;
    this.errors = 0;
  }

  CanvasDropAndRichPasteV11.prototype._resolveScreenId = function (explicit) {
    if (explicit !== undefined && explicit !== null) return explicit;
    var v = this._screenIdOpt;
    if (typeof v === "function") {
      try { return v() || ""; } catch (e) { return ""; }
    }
    return v === null || v === undefined ? "" : v;
  };

  CanvasDropAndRichPasteV11.prototype._rectOf = function (target) {
    var el = target || this._target;
    if (el && typeof el.getBoundingClientRect === "function") {
      try { return el.getBoundingClientRect(); } catch (e) { /* ignore */ }
    }
    if (el) {
      return {
        left: 0, top: 0,
        width: isFiniteNumber(el.clientWidth) ? el.clientWidth : 800,
        height: isFiniteNumber(el.clientHeight) ? el.clientHeight : 600,
      };
    }
    return { left: 0, top: 0, width: 800, height: 600 };
  };

  CanvasDropAndRichPasteV11.prototype.computeDropCoords = function (clientX, clientY, rect, screenId) {
    var coords = normalizeDropCoords(clientX, clientY, rect || this._rectOf());
    return {
      targetX: coords.targetX, targetY: coords.targetY,
      screenId: this._resolveScreenId(screenId),
    };
  };
  CanvasDropAndRichPasteV11.prototype.dropCoordsForEvent = function (ev, screenId) {
    var e = ev && typeof ev === "object" ? ev : {};
    var cx = isFiniteNumber(e.clientX) ? e.clientX : isFiniteNumber(e.x) ? e.x : 0;
    var cy = isFiniteNumber(e.clientY) ? e.clientY : isFiniteNumber(e.y) ? e.y : 0;
    var target = e.currentTarget || e.target || this._target;
    return this.computeDropCoords(cx, cy, this._rectOf(target), screenId);
  };

  CanvasDropAndRichPasteV11.prototype._setOverlay = function (visible) {
    this.dropOverlayVisible = !!visible;
    if (this._overlayEl && this._overlayEl.style) {
      this._overlayEl.style.display = visible ? "" : "none";
      this._overlayEl.style.visibility = visible ? "visible" : "hidden";
    }
    safeCall(this.onDropOverlay, visible);
    safeCall(this.onEvent, { type: "drop.overlay", visible: !!visible });
  };

  CanvasDropAndRichPasteV11.prototype._ensureOverlay = function () {
    if (this._overlayEl) return this._overlayEl;
    var doc = lookupGlobal("document");
    if (doc && typeof doc.createElement === "function" && this._target &&
      typeof this._target.appendChild === "function") {
      try {
        var el = doc.createElement("div");
        el.setAttribute && el.setAttribute("data-yoyo-drop-overlay", "");
        if (el.style) {
          el.style.position = "absolute";
          el.style.display = "none";
        }
        this._target.appendChild(el);
        this._overlayEl = el;
      } catch (e) { /* logical overlay only */ }
    }
    return this._overlayEl;
  };

  CanvasDropAndRichPasteV11.prototype._emitSend = function (msg) {
    if (!safeCall(this.send, msg)) this.errors++;
    return msg;
  };

  CanvasDropAndRichPasteV11.prototype._toast = function (evt) {
    safeCall(this.onProgress, evt);
  };

  /**
   * `dragover` handler: preventDefault (required for drop), show the
   * drop-zone overlay, return normalized coords.
   */
  CanvasDropAndRichPasteV11.prototype.handleDragOver = function (ev) {
    var e = ev && typeof ev === "object" ? ev : {};
    if (typeof e.preventDefault === "function") e.preventDefault();
    this._ensureOverlay();
    this._setOverlay(true);
    var coords = this.dropCoordsForEvent(e);
    this._lastDropCoords = coords;
    return coords;
  };
  CanvasDropAndRichPasteV11.prototype.onDragOver = CanvasDropAndRichPasteV11.prototype.handleDragOver;

  CanvasDropAndRichPasteV11.prototype.handleDragLeave = function (ev) {
    var e = ev && typeof ev === "object" ? ev : {};
    this._setOverlay(false);
    return { ok: true };
  };

  /**
   * Slice one dropped file into `chunkSize` ranges and upload every
   * slice through the chunk callback (parallel fan-out: all reads are
   * started together, completion order does not matter), emitting
   * `file.ole_drop` first and a progress toast per chunk.
   * Returns a promise for the per-file summary.
   */
  CanvasDropAndRichPasteV11.prototype.uploadFile = function (file, coords, fileIndex) {
    var self = this;
    var name = fileNameOf(file, fileIndex || 0);
    var size = fileBytesLength(file);
    var c = coords && typeof coords === "object" ? coords : {};
    var oleDrop = {
      v: 1, type: "file.ole_drop", roomId: this.roomId,
      targetX: isFiniteNumber(c.targetX) ? c.targetX : 0,
      targetY: isFiniteNumber(c.targetY) ? c.targetY : 0,
      screenId: c.screenId !== undefined ? c.screenId : this._resolveScreenId(),
      fileName: name, fileSize: size,
      fileType: file && typeof file.type === "string" ? file.type : "",
      fileIndex: fileIndex || 0,
      chunkSize: this.chunkSize,
      totalChunks: sliceRangeList(size, this.chunkSize).length,
      timestampMs: Date.now(),
    };
    this._emitSend(oleDrop);
    var ranges = sliceRangeList(size, this.chunkSize);
    var totalChunks = ranges.length;
    var sentInFile = 0;
    var reads = ranges.map(function (range) {
      return readFileSlice(file, range.start, range.end, self._readSlice).then(function (bytes) {
        var data = toUint8Array(bytes);
        var chunk = {
          v: 1, type: "file.chunk", roomId: self.roomId,
          fileName: name, fileIndex: fileIndex || 0,
          chunkIndex: range.index, index: range.index,
          totalChunks: totalChunks, chunkCount: totalChunks,
          start: range.start, end: range.end, offset: range.start,
          byteLength: data.length, length: data.length,
          data: data, bytes: data,
          targetX: oleDrop.targetX, targetY: oleDrop.targetY, screenId: oleDrop.screenId,
        };
        self.chunksSent++;
        self.bytesSent += data.length;
        sentInFile += data.length;
        if (self.onChunk) {
          if (!safeCall(self.onChunk, chunk)) self.errors++;
        } else {
          self._emitSend(chunk);
        }
        self._toast({
          type: "transfer.progress", roomId: self.roomId, fileName: name,
          fileIndex: fileIndex || 0,
          sentBytes: sentInFile, totalBytes: size,
          chunkIndex: range.index, totalChunks: totalChunks,
          percent: size > 0 ? roundTo(clamp01(sentInFile / size), 4) : 1,
        });
        return chunk;
      });
    });
    return Promise.all(reads).then(function (chunks) {
      self._toast({
        type: "transfer.progress", roomId: self.roomId, fileName: name,
        fileIndex: fileIndex || 0, sentBytes: size, totalBytes: size,
        chunkIndex: totalChunks, totalChunks: totalChunks, percent: 1, done: true,
      });
      return {
        fileName: name, fileSize: size, totalChunks: totalChunks,
        chunks: chunks, oleDrop: oleDrop,
      };
    });
  };

  /**
   * `drop` handler: hide overlay, normalize coords, `file.ole_drop` +
   * chunked upload per dropped file. Returns a promise for
   * `{ok, coords, files:[summaries]}`.
   */
  CanvasDropAndRichPasteV11.prototype.handleDrop = function (ev) {
    var self = this;
    var e = ev && typeof ev === "object" ? ev : {};
    if (typeof e.preventDefault === "function") e.preventDefault();
    this._setOverlay(false);
    var coords = this.dropCoordsForEvent(e);
    var dt = e.dataTransfer || e.clipboardData || {};
    var files = [];
    try {
      if (dt.files && typeof dt.files.length === "number") {
        for (var i = 0; i < dt.files.length; i++) files.push(dt.files[i]);
      } else if (Array.isArray(dt.files)) {
        files = dt.files.slice();
      }
    } catch (err) { this.errors++; }
    this.dropsHandled++;
    this.filesDropped += files.length;
    var uploads = files.map(function (f, idx) {
      return self.uploadFile(f, coords, idx);
    });
    return Promise.all(uploads).then(function (summaries) {
      safeCall(self.onEvent, { type: "drop.completed", coords: coords, fileCount: files.length });
      return { ok: true, coords: coords, files: summaries };
    });
  };
  CanvasDropAndRichPasteV11.prototype.onDrop = CanvasDropAndRichPasteV11.prototype.handleDrop;

  /* -- rich paste ------------------------------------------------------ */

  function markSeen(self, key) {
    if (!key) return;
    self._seenKeys.set(key, true);
  }

  function alreadySeen(self, key) {
    return !!key && self._seenKeys.has(key);
  }

  /**
   * Record content as "ours" (e.g. just applied from the remote side)
   * so the next local paste of identical content is suppressed as an
   * echo. Accepts strings (text) or byte arrays (images/files).
   */
  CanvasDropAndRichPasteV11.prototype.noteRemoteContent = function (content) {
    var key;
    if (typeof content === "string") {
      key = contentKeyForString(content);
      this._lastTextKey = key;
    } else {
      key = contentKeyForBytes(toUint8Array(content));
      this._lastImageKey = key;
    }
    markSeen(this, key);
    return key;
  };
  CanvasDropAndRichPasteV11.prototype.markContentSeen = CanvasDropAndRichPasteV11.prototype.noteRemoteContent;

  CanvasDropAndRichPasteV11.prototype._hashBytes = function (bytes) {
    return sha256Hex(bytes, this._crypto);
  };

  /**
   * Emit one rich image paste: `clip.format_list` naming the image
   * format, then chunked base64 `clip.block` messages under one
   * `blockKey`. Deduped by content key (echo suppression).
   */
  CanvasDropAndRichPasteV11.prototype.sendImagePaste = function (bytes, mimeType) {
    var self = this;
    var data = toUint8Array(bytes);
    var key = contentKeyForBytes(data);
    if (alreadySeen(this, key) || key === this._lastImageKey) {
      this.deduped++;
      return Promise.resolve({ ok: false, deduped: true, reason: "echo", sha256: null });
    }
    markSeen(this, key);
    this._lastImageKey = key;
    var mime = typeof mimeType === "string" && mimeType ? mimeType : "image/png";
    var blockKey = "clip-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e9).toString(36);
    var ranges = sliceRangeList(data.length, this.chunkSize);
    this._emitSend({
      v: 1, type: "clip.format_list", roomId: this.roomId,
      formats: [{ name: mime, formatName: mime }], formatName: mime,
      blockKey: blockKey, blockCount: ranges.length, contentKey: key,
      timestampMs: Date.now(),
    });
    var blocks = ranges.map(function (range) {
      var slice = data.subarray(range.start, range.end);
      var msg = {
        v: 1, type: "clip.block", roomId: self.roomId,
        blockKey: blockKey, blockId: range.index, id: range.index,
        formatName: mime, chunkIndex: range.index, totalChunks: ranges.length,
        dataB64: bytesToBase64(slice), data: bytesToBase64(slice),
        byteLength: slice.length,
      };
      self._emitSend(msg);
      return msg;
    });
    this.imagePastes++;
    return this._hashBytes(data).then(function (sha) {
      return { ok: true, deduped: false, blockKey: blockKey, blocks: blocks, sha256: sha, contentKey: key, formatName: mime };
    });
  };

  /**
   * Emit one text paste on the fast-path: `clip.text_change`.
   * Identical consecutive text (or text previously noted as remote)
   * is deduped and emits nothing.
   */
  CanvasDropAndRichPasteV11.prototype.sendTextPaste = function (text) {
    var data = typeof text === "string" ? text : String(text === null || text === undefined ? "" : text);
    if (data === "") return { ok: false, reason: "empty" };
    var key = contentKeyForString(data);
    if (key === this._lastTextKey || alreadySeen(this, key)) {
      this.deduped++;
      return { ok: false, deduped: true, reason: "echo", contentKey: key };
    }
    markSeen(this, key);
    this._lastTextKey = key;
    var msg = {
      v: 1, type: "clip.text_change", roomId: this.roomId,
      data: data, text: data, contentKey: key, timestampMs: Date.now(),
    };
    this._emitSend(msg);
    this.textPastes++;
    return { ok: true, deduped: false, contentKey: key, message: msg };
  };

  /**
   * `paste` handler: image items (`image/png`/`image/webp`) take the
   * rich path (`clip.format_list` + `clip.block`); plain text takes
   * the `clip.text_change` fast-path. Returns a promise for a summary
   * `{ok, image?, text?, deduped}`.
   */
  CanvasDropAndRichPasteV11.prototype.handlePaste = function (ev) {
    var self = this;
    var e = ev && typeof ev === "object" ? ev : {};
    if (typeof e.preventDefault === "function") e.preventDefault();
    this.pastesHandled++;
    var cd = e.clipboardData || {};
    var imagePromise = Promise.resolve(null);
    var imageMeta = null;

    var items = [];
    try {
      if (cd.items && typeof cd.items.length === "number") {
        for (var i = 0; i < cd.items.length; i++) items.push(cd.items[i]);
      } else if (Array.isArray(cd.items)) {
        items = cd.items.slice();
      }
    } catch (err) { this.errors++; }

    for (var j = 0; j < items.length; j++) {
      var item = items[j];
      if (!item) continue;
      var type = typeof item.type === "string" ? item.type : "";
      var isFileItem = item.kind === "file" || typeof item.getAsFile === "function";
      if (isFileItem && RICH_IMAGE_TYPES.indexOf(type) !== -1) {
        var blob = null;
        try { blob = typeof item.getAsFile === "function" ? item.getAsFile() : item; } catch (err2) { blob = null; }
        if (blob) {
          imageMeta = { mimeType: type };
          imagePromise = readBlobBytes(blob, this._readSlice).then(function (bytes) {
            return self.sendImagePaste(bytes, type);
          });
        }
        break;
      }
    }
    if (!imageMeta && cd.files && typeof cd.files.length === "number" && cd.files.length > 0) {
      var first = cd.files[0];
      var ftype = first && typeof first.type === "string" ? first.type : "";
      if (RICH_IMAGE_TYPES.indexOf(ftype) !== -1) {
        imageMeta = { mimeType: ftype };
        imagePromise = readBlobBytes(first, this._readSlice).then(function (bytes) {
          return self.sendImagePaste(bytes, ftype);
        });
      }
    }

    var text = "";
    try {
      if (typeof cd.getData === "function") text = cd.getData("text/plain") || "";
    } catch (err3) { text = ""; }
    if (!text && typeof e.clipboardData === "undefined" && typeof e.text === "string") text = e.text;

    var textResult = null;
    if (text) textResult = this.sendTextPaste(text);

    return imagePromise.then(function (imageResult) {
      var anyOk = (imageResult && imageResult.ok) || (textResult && textResult.ok);
      return {
        ok: !!anyOk,
        image: imageResult,
        text: textResult,
        deduped: !!(imageResult && imageResult.deduped) || !!(textResult && textResult.deduped),
        formatName: imageMeta ? imageMeta.mimeType : null,
      };
    });
  };
  CanvasDropAndRichPasteV11.prototype.onPaste = CanvasDropAndRichPasteV11.prototype.handlePaste;

  CanvasDropAndRichPasteV11.prototype.attach = function (target) {
    var el = target || this._target;
    if (!el || typeof el.addEventListener !== "function") return false;
    if (this._attachedTarget === el && this._bound) return true;
    this.detach();
    var self = this;
    this._bound = {
      dragover: function (ev) { self.handleDragOver(ev); },
      dragleave: function (ev) { self.handleDragLeave(ev); },
      drop: function (ev) { self.handleDrop(ev); },
      paste: function (ev) { self.handlePaste(ev); },
    };
    try {
      el.addEventListener("dragover", this._bound.dragover);
      el.addEventListener("dragleave", this._bound.dragleave);
      el.addEventListener("drop", this._bound.drop);
      el.addEventListener("paste", this._bound.paste);
    } catch (e) {
      this.errors++;
      return false;
    }
    this._target = el;
    this._attachedTarget = el;
    this._ensureOverlay();
    return true;
  };

  CanvasDropAndRichPasteV11.prototype.detach = function () {
    var el = this._attachedTarget;
    if (el && this._bound && typeof el.removeEventListener === "function") {
      try { el.removeEventListener("dragover", this._bound.dragover); } catch (e) { /* ignore */ }
      try { el.removeEventListener("dragleave", this._bound.dragleave); } catch (e) { /* ignore */ }
      try { el.removeEventListener("drop", this._bound.drop); } catch (e) { /* ignore */ }
      try { el.removeEventListener("paste", this._bound.paste); } catch (e) { /* ignore */ }
    }
    this._bound = null;
    this._attachedTarget = null;
    this._setOverlay(false);
  };
  CanvasDropAndRichPasteV11.prototype.destroy = CanvasDropAndRichPasteV11.prototype.detach;

  CanvasDropAndRichPasteV11.prototype.getStats = function () {
    return {
      roomId: this.roomId, chunkSize: this.chunkSize,
      dropsHandled: this.dropsHandled, filesDropped: this.filesDropped,
      chunksSent: this.chunksSent, bytesSent: this.bytesSent,
      pastesHandled: this.pastesHandled, textPastes: this.textPastes,
      imagePastes: this.imagePastes, deduped: this.deduped, errors: this.errors,
      dropOverlayVisible: this.dropOverlayVisible,
      lastTextKey: this._lastTextKey, lastImageKey: this._lastImageKey,
    };
  };

  /* ------------------------------------------------------------------ */
  /* Bundle factory                                                     */
  /* ------------------------------------------------------------------ */

  function createV11MultiMonPipEngine(opts) {
    var options = opts || {};
    var manager = new MultiMonitorPopoutManagerV11(options.manager || options);
    var pip = new PictureInPictureControllerV11(options.pip || options);
    var dropPaste = new CanvasDropAndRichPasteV11(options.dropPaste || options);
    return {
      manager: manager,
      pip: pip,
      dropPaste: dropPaste,
      start: function () {
        if (options.dropTarget) dropPaste.attach(options.dropTarget);
        return true;
      },
      stop: function () {
        dropPaste.detach();
      },
      destroy: function () {
        manager.teardown();
        dropPaste.detach();
      },
    };
  }

  /* ------------------------------------------------------------------ */
  /* Exports (UMD)                                                      */
  /* ------------------------------------------------------------------ */

  var api = {
    MultiMonitorPopoutManagerV11: MultiMonitorPopoutManagerV11,
    PictureInPictureControllerV11: PictureInPictureControllerV11,
    CanvasDropAndRichPasteV11: CanvasDropAndRichPasteV11,
    /* Aliases (same constructors, friendlier names). */
    MultiMonitorPopoutManager: MultiMonitorPopoutManagerV11,
    PictureInPictureController: PictureInPictureControllerV11,
    CanvasDropAndRichPaste: CanvasDropAndRichPasteV11,
    createMultiMonitorPopoutManager: function (o) { return new MultiMonitorPopoutManagerV11(o); },
    createPictureInPictureController: function (o) { return new PictureInPictureControllerV11(o); },
    createCanvasDropAndRichPaste: function (o) { return new CanvasDropAndRichPasteV11(o); },
    createV11MultiMonPipEngine: createV11MultiMonPipEngine,
    VIEW_MODES: VIEW_MODES,
    DEFAULT_CHUNK_SIZE: DEFAULT_CHUNK_SIZE,
    DEFAULT_PIP_FPS: DEFAULT_PIP_FPS,
    DEFAULT_MINI_WIDTH: DEFAULT_MINI_WIDTH,
    DEFAULT_MINI_HEIGHT: DEFAULT_MINI_HEIGHT,
    MINI_OPACITY_MIN: MINI_OPACITY_MIN,
    MINI_OPACITY_MAX: MINI_OPACITY_MAX,
    RICH_IMAGE_TYPES: RICH_IMAGE_TYPES,
    BROADCAST_PREFIX: BROADCAST_PREFIX,
    normalizeScreen: normalizeScreen,
    normalizeDropCoords: normalizeDropCoords,
    normalizeGeometry: normalizeGeometry,
    geometryIsVisible: geometryIsVisible,
    sliceRangeList: sliceRangeList,
    fastHash: fastHash,
    contentKeyForString: contentKeyForString,
    contentKeyForBytes: contentKeyForBytes,
    sha256Hex: sha256Hex,
    bytesToBase64: bytesToBase64,
    base64ToBytes: base64ToBytes,
    clamp01: clamp01,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.YoYoMultiMonPipV11 = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
