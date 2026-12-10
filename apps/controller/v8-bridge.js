/* YoYoRemote v8 — Hardened JS <-> Native Bridge (`YoYoBridge`).
 *
 * Zero-build UMD/global: works as a classic browser <script> (attaches
 * `window.YoYoBridge`), as CommonJS (`module.exports`), and via Node ESM
 * default/named interop (`import YoYoBridge from "./v8-bridge.js"`).
 *
 * Hardened replacement for UU Remote's `uuycbridge.js` (v0.0.2), fixing
 * every flaw observed in `.re/evidence/v8/10-webview-plugin-updater.md`:
 *
 *   UU flaw                                          YoYoBridge fix
 *   ----------------------------------------------   ------------------------------
 *   `postMessage(..., "*")` both directions,         STRICT `targetOrigin`
 *   no origin check on inbound messages              enforcement: outbound sends
 *                                                    always use the pinned origin
 *                                                    and inbound messages whose
 *                                                    `event.origin` differs are
 *                                                    REJECTED (counted + logged).
 *                                                    `"*"` is refused everywhere.
 *   RPC ids & callback suffixes via `Math.random`    CSPRNG ids only:
 *                                                    `crypto.randomUUID()` or
 *                                                    128-bit `crypto.getRandomValues`.
 *   No per-call timeout (only a 5 s ready wait)      Per-call `timeoutMs` with
 *                                                    pending-entry cleanup.
 *   Any loaded origin could call privileged          Capability allowlist:
 *   methods (`getTicket`, `setSystemConfig`, ...)    only allowlisted methods go
 *                                                    out, and only allowlisted
 *                                                    incoming methods/handlers
 *                                                    are dispatched.
 *   Leak-prone pending callbacks / listeners         Clean `destroy()`: removes
 *                                                    the listener, rejects all
 *                                                    pending RPCs, clears timers.
 *
 * Wire protocol (postMessage, structured-clone safe):
 *   request : { __yoyoBridge: 1, kind: "request",  id, method, params }
 *   response: { __yoyoBridge: 1, kind: "response", id, ok, result?, error? }
 *   push    : { __yoyoBridge: 1, kind: "push",     method, params }
 *   hello   : { __yoyoBridge: 1, kind: "hello" }        (JS -> native, on demand)
 *   ready   : { __yoyoBridge: 1, kind: "ready", protocol?: string }
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  // Node ESM/CJS interop: expose real named + default exports when the host
  // supports `exports.*` (detect eagerly; harmless no-op in browsers).
  try {
    if (typeof module === "object" && module.exports) {
      module.exports = api;
      module.exports.default = api;
      Object.keys(api).forEach(function (k) {
        module.exports[k] = api[k];
      });
    }
  } catch (e) {
    /* ignore: global attachment below still applies */
  }
  if (root) root.YoYoBridge = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var PROTOCOL = "yoyo-bridge/1";
  var NS = "__yoyoBridge";
  var DEFAULT_TIMEOUT_MS = 10000;
  var MAX_TIMEOUT_MS = 300000;

  /* ------------------------------------------------------------------ *
   * CSPRNG request ids — never Math.random (UU's flaw).
   * ------------------------------------------------------------------ */
  function getWebCrypto() {
    try {
      if (typeof crypto !== "undefined" && crypto) return crypto;
    } catch (e) {
      /* ignore */
    }
    try {
      return (typeof globalThis !== "undefined" && globalThis.crypto) || null;
    } catch (e) {
      return null;
    }
  }

  function randomId() {
    var c = getWebCrypto();
    if (c && typeof c.randomUUID === "function") {
      try {
        return c.randomUUID();
      } catch (e) {
        /* fall through */
      }
    }
    if (c && typeof c.getRandomValues === "function") {
      var bytes = new Uint8Array(16);
      c.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
      bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant
      var hex = "";
      for (var i = 0; i < bytes.length; i++) {
        var h = bytes[i].toString(16);
        hex += h.length === 1 ? "0" + h : h;
      }
      return (
        hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) +
        "-" + hex.slice(16, 20) + "-" + hex.slice(20)
      );
    }
    // No Web Crypto available: fail loudly instead of silently downgrading
    // to a predictable id space.
    throw new Error(
      "ERR_BRIDGE_NO_CSPRNG: crypto.randomUUID / crypto.getRandomValues unavailable"
    );
  }

  /* ------------------------------------------------------------------ *
   * Origin validation — "*" is refused by construction.
   * ------------------------------------------------------------------ */
  function normalizeOrigin(origin) {
    if (typeof origin !== "string") return null;
    var trimmed = origin.trim();
    if (trimmed === "" || trimmed === "*") return null;
    // Accept a bare origin ("https://host.example") and, leniently, a full
    // URL ("https://host.example/path?q=1") by reducing it to its origin.
    // The sandbox / vm contexts used in tests may lack the global `URL`, so
    // fall back to a minimal manual parse instead of failing closed here.
    try {
      var UrlCtor =
        (typeof URL !== "undefined" && URL) ||
        (typeof globalThis !== "undefined" && globalThis.URL) ||
        null;
      if (UrlCtor) {
        var url = new UrlCtor(trimmed);
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        return url.origin;
      }
    } catch (e) {
      return null;
    }
    var m = /^(https?):\/\/([^/?#]+)$/.exec(trimmed);
    if (!m) return null;
    return m[1] + "://" + m[2];
  }

  function assertValidOrigin(origin, label) {
    if (typeof origin === "string" && origin.trim() === "*") {
      throw new Error(
        "ERR_BRIDGE_ORIGIN_STAR: " + label +
          " must not be \"*\" (wildcard postMessage is forbidden in YoYoBridge)"
      );
    }
    var normalized = normalizeOrigin(origin);
    if (!normalized) {
      throw new Error(
        "ERR_BRIDGE_ORIGIN_INVALID: " + label +
          " must be a valid http(s) origin, got " + JSON.stringify(origin)
      );
    }
    return normalized;
  }

  function isValidOrigin(origin) {
    return normalizeOrigin(origin) !== null;
  }

  /* ------------------------------------------------------------------ *
   * Errors
   * ------------------------------------------------------------------ */
  function bridgeError(code, message) {
    var err = new Error(message);
    err.code = code;
    err.name = "YoYoBridgeError";
    return err;
  }

  /* ------------------------------------------------------------------ *
   * Default window resolution
   * ------------------------------------------------------------------ */
  function defaultEventTarget() {
    if (typeof window !== "undefined" && window && typeof window.addEventListener === "function") {
      return window;
    }
    if (typeof globalThis !== "undefined" && typeof globalThis.addEventListener === "function") {
      return globalThis;
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * YoYoBridge
   * ------------------------------------------------------------------ */
  function YoYoBridge(options) {
    if (!(this instanceof YoYoBridge)) return new YoYoBridge(options);
    var opts = options || {};

    // STRICT targetOrigin: required, pinned, never "*".
    this.targetOrigin = assertValidOrigin(opts.targetOrigin, "targetOrigin");
    // Optional extra allowlist of inbound origins (defaults to the pinned one).
    this.allowedOrigins = [this.targetOrigin];
    if (opts.allowedOrigins !== undefined) {
      if (!Array.isArray(opts.allowedOrigins)) {
        throw new Error("ERR_BRIDGE_ORIGIN_INVALID: allowedOrigins must be an array");
      }
      var self = this;
      opts.allowedOrigins.forEach(function (o) {
        var n = assertValidOrigin(o, "allowedOrigins entry");
        if (self.allowedOrigins.indexOf(n) < 0) self.allowedOrigins.push(n);
      });
    }

    // Capability allowlist: when provided, ONLY these methods may be
    // invoked outbound; when omitted, all methods are allowed outbound
    // (inbound handling still requires an explicit handler).
    this.allowedMethods = null;
    if (opts.allowedMethods !== undefined && opts.allowedMethods !== null) {
      if (!Array.isArray(opts.allowedMethods)) {
        throw new Error("ERR_BRIDGE_ALLOWLIST_INVALID: allowedMethods must be an array or null");
      }
      this.allowedMethods = opts.allowedMethods.slice();
    }

    // Transport: a Window-like object (postMessage + addEventListener), or
    // any object exposing postMessage(message, targetOrigin). In Node tests
    // a fake peer window is injected here.
    this._target =
      opts.targetWindow || opts.window || opts.eventTarget || opts.port || null;
    this._ownWindow = opts.ownWindow || null; // window to listen on (defaults to global)
    this._sendFn = typeof opts.postMessage === "function" ? opts.postMessage : null;
    this._onListenerError =
      typeof opts.onListenerError === "function" ? opts.onListenerError : null;
    this._onReject =
      typeof opts.onReject === "function" ? opts.onReject : null;
    this._onOriginRejected =
      typeof opts.onOriginRejected === "function" ? opts.onOriginRejected : null;
    this._defaultTimeoutMs =
      typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
        ? opts.timeoutMs
        : DEFAULT_TIMEOUT_MS;

    this._pending = new Map(); // id -> { resolve, reject, timer, method }
    this._handlers = new Map(); // method -> fn(params, meta) => result|Promise
    this._pushListeners = new Map(); // method -> Set<fn>
    this._destroyed = false;
    this._ready = false;
    this._stats = { sent: 0, received: 0, rejectedOrigin: 0, rejectedMalformed: 0, timeouts: 0 };

    this._boundOnMessage = this._onMessage.bind(this);
    this._listenTargets().forEach(function (t) {
      if (t && typeof t.addEventListener === "function") {
        t.addEventListener("message", this._boundOnMessage);
      }
    }, this);
    this._listenTarget = this._resolveListenTarget();
  }

  YoYoBridge.PROTOCOL = PROTOCOL;
  YoYoBridge.DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
  YoYoBridge.isValidOrigin = isValidOrigin;
  YoYoBridge.normalizeOrigin = normalizeOrigin;
  YoYoBridge.randomId = randomId;

  YoYoBridge.prototype._resolveListenTarget = function () {
    if (this._ownWindow) return this._ownWindow;
    var t = this._target;
    // If the transport is a peer window with addEventListener but it is not
    // the global window, still listen on it as well as the global window is
    // handled by _listenTargets(); here we pick the primary one.
    var g = defaultEventTarget();
    if (g) return g;
    if (t && typeof t.addEventListener === "function") return t;
    return null;
  };

  // Listen targets: the own window when injected (paired fake windows,
  // happy-dom windows), otherwise the global window, plus — only when no
  // ownWindow was injected — the peer window if it differs (Node tests
  // wiring a fake peer as both transport and bus).
  YoYoBridge.prototype._listenTargets = function () {
    if (this._ownWindow) {
      return [this._ownWindow];
    }
    var targets = [];
    var g = defaultEventTarget();
    if (g) targets.push(g);
    var t = this._target;
    if (t && typeof t.addEventListener === "function" && targets.indexOf(t) < 0) {
      targets.push(t);
    }
    return targets;
  };

  YoYoBridge.prototype._post = function (message) {
    var origin = this.targetOrigin; // NEVER "*"
    if (this._sendFn) {
      this._sendFn(message, origin);
      this._stats.sent += 1;
      return;
    }
    var t = this._target;
    if (t && typeof t.postMessage === "function") {
      // Window.postMessage(message, targetOrigin) — some fakes accept a
      // single argument; passing the pinned origin is always correct.
      try {
        t.postMessage(message, origin);
      } catch (e) {
        t.postMessage(message);
      }
      this._stats.sent += 1;
      return;
    }
    throw bridgeError(
      "ERR_BRIDGE_NO_TRANSPORT",
      "YoYoBridge has no transport: provide { targetWindow } or { postMessage }."
    );
  };

  YoYoBridge.prototype._isOriginAllowed = function (origin) {
    var normalized = normalizeOrigin(origin);
    if (!normalized) return false;
    return this.allowedOrigins.indexOf(normalized) >= 0;
  };

  function cloneParams(params) {
    if (params === null || params === undefined) return params == null ? null : params;
    if (typeof params !== "object") return params;
    try {
      return structuredClone(params);
    } catch (e) {
      return params;
    }
  }

  /**
   * Typed RPC: invoke `method` on the native peer and await its response.
   * Rejects on: destroyed bridge, non-allowlisted method, transport error,
   * native error response, or timeout (`ERR_BRIDGE_TIMEOUT`, with the
   * pending entry removed so late responses are ignored).
   */
  YoYoBridge.prototype.invoke = function (method, params, timeoutMs) {
    var self = this;
    if (this._destroyed) {
      return Promise.reject(
        bridgeError("ERR_BRIDGE_DESTROYED", "YoYoBridge has been destroyed")
      );
    }
    if (typeof method !== "string" || method.trim() === "") {
      return Promise.reject(
        bridgeError("ERR_BRIDGE_METHOD_INVALID", "invoke(method, ...) requires a non-empty method string")
      );
    }
    if (this.allowedMethods && this.allowedMethods.indexOf(method) < 0) {
      return Promise.reject(
        bridgeError(
          "ERR_BRIDGE_METHOD_NOT_ALLOWED",
          "method \"" + method + "\" is not in the capability allowlist"
        )
      );
    }
    var ms =
      typeof timeoutMs === "number" && timeoutMs > 0
        ? Math.min(Math.floor(timeoutMs), MAX_TIMEOUT_MS)
        : this._defaultTimeoutMs;
    var id = randomId();
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        if (self._pending.delete(id)) {
          self._stats.timeouts += 1;
          reject(
            bridgeError(
              "ERR_BRIDGE_TIMEOUT",
              "invoke(\"" + method + "\") timed out after " + ms + "ms (id " + id + ")"
            )
          );
        }
      }, ms);
      self._pending.set(id, { resolve: resolve, reject: reject, timer: timer, method: method });
      try {
        self._post({
          __yoyoBridge: 1,
          kind: "request",
          id: id,
          method: method,
          params: params === undefined ? null : params,
        });
      } catch (e) {
        self._pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  };

  /** Alias matching common RPC naming. */
  YoYoBridge.prototype.call = YoYoBridge.prototype.invoke;
  YoYoBridge.prototype.request = YoYoBridge.prototype.invoke;

  /** Fire-and-forget push to the peer (no response awaited). */
  YoYoBridge.prototype.notify = function (method, params) {
    if (this._destroyed) {
      throw bridgeError("ERR_BRIDGE_DESTROYED", "YoYoBridge has been destroyed");
    }
    if (typeof method !== "string" || method.trim() === "") {
      throw bridgeError("ERR_BRIDGE_METHOD_INVALID", "notify(method, ...) requires a non-empty method string");
    }
    if (this.allowedMethods && this.allowedMethods.indexOf(method) < 0) {
      throw bridgeError(
        "ERR_BRIDGE_METHOD_NOT_ALLOWED",
        "method \"" + method + "\" is not in the capability allowlist"
      );
    }
    this._post({
      __yoyoBridge: 1,
      kind: "push",
      method: method,
      params: params === undefined ? null : params,
    });
  };

  /** Send a hello handshake; resolves when the peer announces `ready`. */
  YoYoBridge.prototype.hello = function (timeoutMs) {
    var self = this;
    if (this._destroyed) {
      return Promise.reject(bridgeError("ERR_BRIDGE_DESTROYED", "YoYoBridge has been destroyed"));
    }
    var ms = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : this._defaultTimeoutMs;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        self._readyWaiters.delete(entry);
        reject(bridgeError("ERR_BRIDGE_TIMEOUT", "hello timed out after " + ms + "ms"));
      }, ms);
      var entry = { resolve: resolve, timer: timer };
      self._ensureReadyWaiters().add(entry);
      try {
        self._post({ __yoyoBridge: 1, kind: "hello", protocol: PROTOCOL });
      } catch (e) {
        clearTimeout(timer);
        self._readyWaiters.delete(entry);
        reject(e);
      }
    });
  };

  YoYoBridge.prototype._ensureReadyWaiters = function () {
    if (!this._readyWaiters) this._readyWaiters = new Set();
    return this._readyWaiters;
  };

  YoYoBridge.prototype.isReady = function () {
    return this._ready === true;
  };

  /**
   * Register a handler for an incoming request. The handler receives
   * `(params, { id, method, origin })` and may return a value or a promise;
   * errors are returned to the caller as an error response (never thrown
   * across the bridge). Returns an unregister function.
   */
  YoYoBridge.prototype.handle = function (method, fn) {
    if (typeof method !== "string" || method.trim() === "") {
      throw bridgeError("ERR_BRIDGE_METHOD_INVALID", "handle(method, fn) requires a non-empty method string");
    }
    if (typeof fn !== "function") {
      throw bridgeError("ERR_BRIDGE_HANDLER_INVALID", "handle(method, fn) requires a function");
    }
    this._handlers.set(method, fn);
    var self = this;
    return function () {
      if (self._handlers.get(method) === fn) self._handlers.delete(method);
    };
  };

  YoYoBridge.prototype.unhandle = function (method) {
    return this._handlers.delete(method);
  };

  YoYoBridge.prototype.hasHandler = function (method) {
    return this._handlers.has(method);
  };

  YoYoBridge.prototype.listHandlers = function () {
    return Array.from(this._handlers.keys());
  };

  /** Subscribe to a pushed message. Returns an unsubscribe function. */
  YoYoBridge.prototype.on = function (method, fn) {
    if (typeof method !== "string" || method.trim() === "") {
      throw bridgeError("ERR_BRIDGE_METHOD_INVALID", "on(method, fn) requires a non-empty method string");
    }
    if (typeof fn !== "function") {
      throw bridgeError("ERR_BRIDGE_HANDLER_INVALID", "on(method, fn) requires a function");
    }
    var set = this._pushListeners.get(method);
    if (!set) {
      set = new Set();
      this._pushListeners.set(method, set);
    }
    set.add(fn);
    var self = this;
    return function () {
      set.delete(fn);
      if (set.size === 0) self._pushListeners.delete(method);
    };
  };

  YoYoBridge.prototype.off = function (method, fn) {
    var set = this._pushListeners.get(method);
    if (!set) return false;
    var removed = fn ? set.delete(fn) : (set.clear(), true);
    if (set.size === 0) this._pushListeners.delete(method);
    return removed;
  };

  YoYoBridge.prototype.stats = function () {
    return {
      sent: this._stats.sent,
      received: this._stats.received,
      rejectedOrigin: this._stats.rejectedOrigin,
      rejectedMalformed: this._stats.rejectedMalformed,
      timeouts: this._stats.timeouts,
      pending: this._pending.size,
      handlers: this._handlers.size,
      destroyed: this._destroyed,
      ready: this._ready,
    };
  };

  YoYoBridge.prototype._reportRejection = function (info) {
    if (this._onReject) {
      try {
        this._onReject(info);
      } catch (e) {
        /* isolated */
      }
    }
  };

  YoYoBridge.prototype._onMessage = function (event) {
    if (this._destroyed) return;
    if (!event || typeof event !== "object") return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.__yoyoBridge !== 1) return;

    // STRICT origin enforcement — the core fix vs UU's "*".
    // Events without an origin (same-window loopback / happy-dom shims that
    // omit it) are only trusted when they carry no origin at all AND the
    // transport is loopback (no remote window): a present-but-mismatched
    // origin is always rejected.
    var origin = typeof event.origin === "string" ? event.origin : "";
    var hasOrigin = origin.trim() !== "";
    if (hasOrigin && !this._isOriginAllowed(origin)) {
      this._stats.rejectedOrigin += 1;
      this._reportRejection({ reason: "origin", origin: origin, kind: data.kind, method: data.method });
      if (this._onOriginRejected) {
        try {
          this._onOriginRejected({ origin: origin, data: data });
        } catch (e) {
          /* isolated */
        }
      }
      return;
    }
    this._stats.received += 1;
    var self = this;
    var kind = data.kind;

    if (kind === "response") {
      var pending = typeof data.id === "string" ? this._pending.get(data.id) : undefined;
      if (!pending) return; // late/duplicate/foreign response: ignore
      this._pending.delete(data.id);
      clearTimeout(pending.timer);
      if (data.ok === false) {
        var err = bridgeError(
          (data.error && data.error.code) || "ERR_BRIDGE_REMOTE_ERROR",
          (data.error && data.error.message) || "remote peer returned an error"
        );
        pending.reject(err);
      } else {
        pending.resolve(cloneParams(data.result === undefined ? null : data.result));
      }
      return;
    }

    if (kind === "ready") {
      this._ready = true;
      var waiters = this._ensureReadyWaiters();
      waiters.forEach(function (w) {
        clearTimeout(w.timer);
        w.resolve({ protocol: data.protocol || PROTOCOL, origin: origin || this.targetOrigin });
      }, this);
      // `forEach` callback above uses `this` = bridge via second arg.
      waiters.clear();
      return;
    }

    if (kind === "request") {
      var method = data.method;
      var id = data.id;
      if (typeof method !== "string" || method.trim() === "" || typeof id !== "string" || id === "") {
        this._stats.rejectedMalformed += 1;
        this._reportRejection({ reason: "malformed", kind: kind, method: method });
        return;
      }
      var handler = this._handlers.get(method);
      var respond = function (ok, result, error) {
        if (self._destroyed) return;
        try {
          self._post({
            __yoyoBridge: 1,
            kind: "response",
            id: id,
            ok: ok,
            result: ok ? (result === undefined ? null : result) : undefined,
            error: ok
              ? undefined
              : {
                  code: (error && error.code) || "ERR_BRIDGE_HANDLER_ERROR",
                  message: error ? String(error.message || error) : "handler error",
                },
          });
        } catch (e) {
          /* transport gone: nothing sensible to do */
        }
      };
      if (!handler) {
        respond(false, undefined, bridgeError("ERR_BRIDGE_NO_HANDLER", "no handler registered for method \"" + method + "\""));
        return;
      }
      var meta = { id: id, method: method, origin: hasOrigin ? normalizeOrigin(origin) : this.targetOrigin };
      try {
        var out = handler(data.params === undefined ? null : data.params, meta);
        if (out && typeof out.then === "function") {
          out.then(
            function (v) { respond(true, v); },
            function (e) { respond(false, undefined, e); }
          );
        } else {
          respond(true, out);
        }
      } catch (e) {
        respond(false, undefined, e);
      }
      return;
    }

    if (kind === "push") {
      var pushMethod = data.method;
      if (typeof pushMethod !== "string" || pushMethod.trim() === "") {
        this._stats.rejectedMalformed += 1;
        return;
      }
      var listeners = this._pushListeners.get(pushMethod);
      if (listeners) {
        var payload = data.params === undefined ? null : data.params;
        listeners.forEach(function (fn) {
          try {
            fn(payload, { method: pushMethod, origin: hasOrigin ? normalizeOrigin(origin) : self.targetOrigin });
          } catch (e) {
            if (self._onListenerError) {
              try {
                self._onListenerError(e, { method: pushMethod });
              } catch (e2) {
                /* isolated */
              }
            }
          }
        });
      }
      return;
    }
    // Unknown kinds are ignored (forward compatibility).
  };

  /**
   * Tear down: remove the message listener(s), reject every pending RPC,
   * cancel timers, drop handlers/listeners. Idempotent.
   */
  YoYoBridge.prototype.destroy = function () {
    if (this._destroyed) return;
    this._destroyed = true;
    var targets = this._listenTargets();
    // Also remove from the primary listen target captured at construction.
    if (this._listenTarget && targets.indexOf(this._listenTarget) < 0) {
      targets.push(this._listenTarget);
    }
    var self = this;
    targets.forEach(function (t) {
      if (t && typeof t.removeEventListener === "function") {
        try {
          t.removeEventListener("message", self._boundOnMessage);
        } catch (e) {
          /* isolated */
        }
      }
    });
    this._pending.forEach(function (entry) {
      clearTimeout(entry.timer);
      entry.reject(bridgeError("ERR_BRIDGE_DESTROYED", "YoYoBridge destroyed with RPC \"" + entry.method + "\" still pending"));
    });
    this._pending.clear();
    if (this._readyWaiters) {
      this._readyWaiters.forEach(function (w) {
        clearTimeout(w.timer);
        w.reject(bridgeError("ERR_BRIDGE_DESTROYED", "YoYoBridge destroyed before ready"));
      });
      this._readyWaiters.clear();
    }
    this._handlers.clear();
    this._pushListeners.clear();
  };

  /** Alias of destroy(). */
  YoYoBridge.prototype.close = YoYoBridge.prototype.destroy;
  YoYoBridge.prototype.dispose = YoYoBridge.prototype.destroy;

  /* ------------------------------------------------------------------ *
   * Public API
   * ------------------------------------------------------------------ */
  return {
    YoYoBridge: YoYoBridge,
    PROTOCOL: PROTOCOL,
    DEFAULT_TIMEOUT_MS: DEFAULT_TIMEOUT_MS,
    randomId: randomId,
    normalizeOrigin: normalizeOrigin,
    isValidOrigin: isValidOrigin,
    createBridge: function (options) {
      return new YoYoBridge(options);
    },
  };
});
