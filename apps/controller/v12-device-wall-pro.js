/**
 * YoYoRemote v12 — Device Wall Pro (Live Multi-Device Thumbnail Wall)
 * Classic browser UMD: window.YoYoDeviceWallProV12. Zero ESM syntax.
 * Surpasses UU Remote 4.50 device wall: live thumbnails (REST poll or WS
 * device.thumbnail push), RTT pills, OS badges, group/favorite/search
 * filtering, custom alias & notes persisted to localStorage, 1-click WOL,
 * 1-click Instant Control, and a 2x2 / 3x3 multi-preview live wall that
 * pauses auto-refresh while the tab is hidden.
 */
(function (global, factory) {
  if (typeof module === "object" && module !== null && typeof module.exports === "object") {
    module.exports = factory();
  } else {
    global.YoYoDeviceWallProV12 = factory();
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var STORAGE_KEY = "yoyo" + "remote.v12.deviceWall.meta";
  var WALL_MODES = ["grid", "2x2", "3x3"];
  var DEFAULT_THUMB_INTERVAL_MS = 5000;

  function memoryStorage() {
    var map = new Map();
    return {
      getItem: function (k) { return map.has(k) ? map.get(k) : null; },
      setItem: function (k, v) { map.set(k, String(v)); },
      removeItem: function (k) { map.delete(k); },
    };
  }

  function defaultStorage(win) {
    try {
      if (win && win.localStorage) return win.localStorage;
    } catch (e) { /* fall through */ }
    try {
      if (typeof localStorage !== "undefined" && localStorage) return localStorage;
    } catch (e2) { /* fall through */ }
    return null;
  }

  function normalizeDevice(raw) {
    if (!raw || typeof raw !== "object") return null;
    var id = raw.id != null ? String(raw.id) : (raw.deviceId != null ? String(raw.deviceId) : "");
    if (!id) return null;
    var rtt = raw.rttMs != null ? raw.rttMs : (raw.latencyMs != null ? raw.latencyMs : (raw.rtt != null ? raw.rtt : null));
    return {
      id: id,
      name: String(raw.name || raw.hostName || raw.hostname || id),
      os: String(raw.os || raw.platform || raw.osName || "Unknown"),
      online: raw.online != null ? !!raw.online : (raw.status ? String(raw.status) === "online" : false),
      status: raw.status || (raw.online ? "online" : "offline"),
      rttMs: rtt == null || rtt === "" || !isFinite(Number(rtt)) ? null : Number(rtt),
      thumbnail: raw.thumbnail || raw.thumbnailUrl || raw.dataUrl || null,
      group: raw.group != null && raw.group !== "" ? String(raw.group) : null,
      lastSeenAt: raw.lastSeenAt || raw.lastSeen || null,
    };
  }

  function formatRtt(rttMs) {
    if (rttMs == null || !isFinite(Number(rttMs))) return "--";
    return Math.round(Number(rttMs)) + "ms";
  }

  function rttHealth(rttMs) {
    if (rttMs == null || !isFinite(Number(rttMs))) return "unknown";
    var n = Number(rttMs);
    if (n < 50) return "good";
    if (n < 120) return "warn";
    return "bad";
  }

  function osLabel(os) {
    var s = String(os || "Unknown");
    var low = s.toLowerCase();
    if (low.indexOf("win") >= 0) return "Windows";
    if (low.indexOf("mac") >= 0 || low.indexOf("darwin") >= 0) return "macOS";
    if (low.indexOf("android") >= 0) return "Android";
    if (low.indexOf("ios") >= 0 || low.indexOf("iphone") >= 0 || low.indexOf("ipad") >= 0) return "iOS";
    if (low.indexOf("linux") >= 0) return "Linux";
    return s;
  }

  /**
   * Pure filter: opts {group, search, favorites(Set|array), metaById, aliases, notes}
   * group: "all" | "favorites" | custom group name. Search matches display
   * name, alias, note, os and id (case-insensitive).
   */
  function filterDevices(devices, opts) {
    opts = opts || {};
    var list = (devices || []).map(normalizeDevice).filter(Boolean);
    var favorites = opts.favorites;
    var favSet = favorites instanceof Set ? favorites : new Set(favorites || []);
    var metaById = opts.metaById || {};
    var aliases = opts.aliases || {};
    var notes = opts.notes || {};
    var groups = opts.groups || {};
    var group = opts.group || "all";
    var search = String(opts.search || "").trim().toLowerCase();
    return list.filter(function (d) {
      var meta = metaById[d.id] || {};
      var devGroup = meta.group || groups[d.id] || d.group || null;
      if (group === "favorites") {
        if (!favSet.has(d.id) && !meta.favorite) return false;
      } else if (group && group !== "all") {
        if (devGroup !== group) return false;
      }
      if (search) {
        var alias = meta.alias || aliases[d.id] || "";
        var note = meta.note || notes[d.id] || "";
        var hay = [d.name, d.id, d.os, osLabel(d.os), alias, note, devGroup || ""].join(" ").toLowerCase();
        if (hay.indexOf(search) < 0) return false;
      }
      return true;
    });
  }

  function DeviceWallProV12(opts) {
    opts = opts || {};
    this._opts = opts;
    this._doc = opts.document || (typeof document !== "undefined" ? document : null);
    this._win = opts.window || (typeof window !== "undefined" ? window : null);
    this._storage = opts.storage || defaultStorage(this._win) || memoryStorage();
    this._fetch = opts.fetch || opts.fetchFn || (this._win && this._win.fetch ? this._win.fetch.bind(this._win) : (typeof fetch !== "undefined" ? fetch : null));
    this._now = typeof opts.now === "function" ? opts.now : function () { return Date.now(); };
    this._setInterval = opts.setInterval || function (fn, ms) { return setInterval(fn, ms); };
    this._clearInterval = opts.clearInterval || function (id) { clearInterval(id); };
    this._isHidden = typeof opts.isHidden === "function" ? opts.isHidden : null;
    this._onControl = opts.onControl || opts.onInstantControl || null;
    this._onWake = opts.onWake || opts.onWol || null;
    this._onMetaChange = opts.onMetaChange || opts.onPersist || null;
    this._onThumbnailRefresh = opts.onThumbnailRefresh || null;
    this._fetchThumbnail = opts.fetchThumbnail || null;
    this.thumbnailIntervalMs = opts.thumbnailIntervalMs != null ? opts.thumbnailIntervalMs : DEFAULT_THUMB_INTERVAL_MS;

    this._devices = new Map();
    this._favorites = new Set();
    this._aliases = {};
    this._notes = {};
    this._groups = {};
    this._loadMeta();

    this._activeGroup = opts.group || "all";
    this._search = opts.search || "";
    var mode = String(opts.wallMode || opts.mode || "grid");
    if (mode === "2" || mode === "4") mode = "2x2";
    if (mode === "3" || mode === "9") mode = "3x3";
    this._wallMode = WALL_MODES.indexOf(mode) >= 0 ? mode : "grid";
    this._timer = null;
    this._root = null;
    this._pausedTicks = 0;
    this._tickCount = 0;
    this._lastTickAt = null;
    if (opts.devices) this.setDevices(opts.devices);
  }

  DeviceWallProV12.prototype._loadMeta = function () {
    try {
      var raw = this._storage.getItem(STORAGE_KEY);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (Array.isArray(parsed.favorites)) {
        var s = this;
        parsed.favorites.forEach(function (id) { s._favorites.add(String(id)); });
      }
      if (parsed.aliases && typeof parsed.aliases === "object") this._aliases = parsed.aliases;
      if (parsed.notes && typeof parsed.notes === "object") this._notes = parsed.notes;
      if (parsed.groups && typeof parsed.groups === "object") this._groups = parsed.groups;
    } catch (e) { /* corrupted meta: start clean */ }
  };

  DeviceWallProV12.prototype._persist = function () {
    var payload = {
      favorites: Array.from(this._favorites),
      aliases: this._aliases,
      notes: this._notes,
      groups: this._groups,
    };
    try { this._storage.setItem(STORAGE_KEY, JSON.stringify(payload)); } catch (e) { /* storage full/blocked */ }
    if (this._onMetaChange) {
      try { this._onMetaChange({ deviceId: null, meta: this.getPersistedMeta() }); } catch (e2) { /* listener errors must not break UI */ }
    }
    return payload;
  };

  DeviceWallProV12.prototype.getPersistedMeta = function () {
    return {
      favorites: Array.from(this._favorites),
      aliases: Object.assign({}, this._aliases),
      notes: Object.assign({}, this._notes),
      groups: Object.assign({}, this._groups),
    };
  };

  DeviceWallProV12.prototype.setDevices = function (list) {
    this._devices = new Map();
    var self = this;
    (list || []).forEach(function (raw) {
      var d = normalizeDevice(raw);
      if (d) self._devices.set(d.id, d);
    });
    this.render();
    return this.getDevices();
  };

  DeviceWallProV12.prototype.upsertDevice = function (raw) {
    var d = normalizeDevice(raw);
    if (!d) return null;
    this._devices.set(d.id, d);
    this.render();
    return Object.assign({}, d);
  };

  DeviceWallProV12.prototype.getDevices = function () {
    return Array.from(this._devices.values()).map(function (d) { return Object.assign({}, d); });
  };

  DeviceWallProV12.prototype.getDevice = function (id) {
    var d = this._devices.get(String(id));
    return d ? Object.assign({}, d) : undefined;
  };

  DeviceWallProV12.prototype.getMeta = function (id) {
    var sid = String(id);
    var dev = this._devices.get(sid);
    return {
      favorite: this._favorites.has(sid),
      alias: this._aliases[sid] || "",
      note: this._notes[sid] || "",
      group: this._groups[sid] || (dev ? dev.group : null) || null,
      displayName: this._aliases[sid] || (dev ? dev.name : sid),
    };
  };

  DeviceWallProV12.prototype.displayName = function (deviceOrId) {
    var d = typeof deviceOrId === "string" ? this._devices.get(deviceOrId) : deviceOrId;
    if (!d) return "";
    return this._aliases[d.id] || d.name;
  };

  DeviceWallProV12.prototype.getGroups = function () {
    var set = new Set();
    var self = this;
    this._devices.forEach(function (d) {
      var g = self._groups[d.id] || d.group;
      if (g) set.add(String(g));
    });
    Object.keys(this._groups).forEach(function (k) { if (self._groups[k]) set.add(String(self._groups[k])); });
    return ["all", "favorites"].concat(Array.from(set).sort());
  };

  DeviceWallProV12.prototype.setGroup = function (group) {
    this._activeGroup = group || "all";
    this.render();
    return this._activeGroup;
  };

  DeviceWallProV12.prototype.getGroup = function () { return this._activeGroup; };

  DeviceWallProV12.prototype.setSearch = function (query) {
    this._search = query == null ? "" : String(query);
    this.render();
    return this._search;
  };

  DeviceWallProV12.prototype.getSearch = function () { return this._search; };

  DeviceWallProV12.prototype.getVisibleDevices = function () {
    var metaById = {};
    var self = this;
    this._devices.forEach(function (d) { metaById[d.id] = self.getMeta(d.id); });
    return filterDevices(this.getDevices(), {
      group: this._activeGroup,
      search: this._search,
      favorites: this._favorites,
      metaById: metaById,
      aliases: this._aliases,
      notes: this._notes,
      groups: this._groups,
    });
  };

  DeviceWallProV12.prototype.getWallDevices = function () {
    var visible = this.getVisibleDevices();
    if (this._wallMode === "2x2") {
      var online = visible.filter(function (d) { return d.online; });
      return (online.length ? online : visible).slice(0, 4);
    }
    if (this._wallMode === "3x3") {
      var online3 = visible.filter(function (d) { return d.online; });
      return (online3.length ? online3 : visible).slice(0, 9);
    }
    return visible;
  };

  DeviceWallProV12.prototype.isFavorite = function (id) { return this._favorites.has(String(id)); };

  DeviceWallProV12.prototype.toggleFavorite = function (id) {
    var sid = String(id);
    var nowFav;
    if (this._favorites.has(sid)) { this._favorites.delete(sid); nowFav = false; }
    else { this._favorites.add(sid); nowFav = true; }
    this._persist();
    if (this._onMetaChange) { /* already notified by _persist */ }
    this.render();
    return nowFav;
  };

  DeviceWallProV12.prototype.setAlias = function (id, alias) {
    var sid = String(id);
    var v = alias == null ? "" : String(alias).trim();
    if (v) this._aliases[sid] = v; else delete this._aliases[sid];
    this._persist();
    this.render();
    return this.getMeta(sid);
  };

  DeviceWallProV12.prototype.setNote = function (id, note) {
    var sid = String(id);
    var v = note == null ? "" : String(note);
    if (v.trim()) this._notes[sid] = v; else delete this._notes[sid];
    this._persist();
    this.render();
    return this.getMeta(sid);
  };

  DeviceWallProV12.prototype.setGroupForDevice = function (id, group) {
    var sid = String(id);
    var v = group == null ? "" : String(group).trim();
    if (v) this._groups[sid] = v; else delete this._groups[sid];
    this._persist();
    this.render();
    return this.getMeta(sid);
  };

  DeviceWallProV12.prototype.thumbnailUrl = function (id) {
    return "/api/v1/devices/" + encodeURIComponent(String(id)) + "/thumbnail";
  };

  DeviceWallProV12.prototype.applyThumbnail = function (id, dataUrl, extra) {
    var sid = String(id);
    var d = this._devices.get(sid);
    if (!d) return null;
    if (typeof dataUrl === "string" && dataUrl) d.thumbnail = dataUrl;
    d.thumbnailUpdatedAt = this._now();
    if (extra && extra.rttMs != null) d.rttMs = Number(extra.rttMs);
    if (extra && extra.online != null) { d.online = !!extra.online; d.status = d.online ? "online" : "offline"; }
    this._updateCardThumbnail(d);
    return Object.assign({}, d);
  };

  DeviceWallProV12.prototype.updateLatency = function (id, rttMs) {
    var d = this._devices.get(String(id));
    if (!d) return null;
    d.rttMs = rttMs == null ? null : Number(rttMs);
    this.render();
    return Object.assign({}, d);
  };

  DeviceWallProV12.prototype.setOnline = function (id, online) {
    var d = this._devices.get(String(id));
    if (!d) return null;
    d.online = !!online;
    d.status = d.online ? "online" : "offline";
    this.render();
    return Object.assign({}, d);
  };

  /** Handle WS push messages: device.thumbnail / device.latency / device.status */
  DeviceWallProV12.prototype.handleMessage = function (msg) {
    if (!msg || typeof msg !== "object") return null;
    var type = msg.type || msg.event || "";
    var payload = msg.payload || msg.data || msg;
    var id = payload.deviceId != null ? payload.deviceId : (payload.id != null ? payload.id : null);
    if (id == null) return null;
    if (type === "device.thumbnail" || type === "device.thumbnail.updated") {
      return this.applyThumbnail(id, payload.thumbnail || payload.dataUrl || payload.thumbnailUrl || payload.image, payload);
    }
    if (type === "device.latency" || type === "device.rtt") {
      return this.updateLatency(id, payload.rttMs != null ? payload.rttMs : payload.latencyMs);
    }
    if (type === "device.status" || type === "device.online" || type === "device.offline") {
      var online = payload.online != null ? payload.online : (type !== "device.offline");
      return this.setOnline(id, online);
    }
    return null;
  };

  DeviceWallProV12.prototype.wake = function (id) {
    var sid = String(id);
    var url = "/api/v1/devices/" + encodeURIComponent(sid) + "/wol";
    var self = this;
    function finish(result) {
      if (self._onWake) { try { self._onWake(result); } catch (e) { /* ignore */ } }
      return result;
    }
    if (this._fetch) {
      var p;
      try {
        p = this._fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      } catch (e) {
        return Promise.resolve(finish({ ok: false, deviceId: sid, url: url, error: String(e && e.message || e) }));
      }
      if (p && typeof p.then === "function") {
        return p.then(function (res) {
          var ok = !res || res.ok !== false;
          return finish({ ok: ok, deviceId: sid, url: url, status: res && res.status != null ? res.status : null });
        }).catch(function (err) {
          return finish({ ok: false, deviceId: sid, url: url, error: String(err && err.message || err) });
        });
      }
      return Promise.resolve(finish({ ok: true, deviceId: sid, url: url }));
    }
    return Promise.resolve(finish({ ok: false, deviceId: sid, url: url, error: "no_fetch" }));
  };
  DeviceWallProV12.prototype.wakeDevice = DeviceWallProV12.prototype.wake;

  DeviceWallProV12.prototype.instantControl = function (id) {
    var sid = String(id);
    var d = this._devices.get(sid);
    if (!d) return { ok: false, deviceId: sid, reason: "not_found" };
    if (!d.online) return { ok: false, deviceId: sid, reason: "offline" };
    if (this._onControl) { try { this._onControl({ deviceId: sid, device: Object.assign({}, d) }); } catch (e) { /* ignore */ } }
    return { ok: true, deviceId: sid, reason: null };
  };

  DeviceWallProV12.prototype.isHiddenNow = function () {
    if (this._isHidden) { try { return !!this._isHidden(); } catch (e) { return false; } }
    if (this._doc && this._doc.hidden) return true;
    if (this._win && this._win.document && this._win.document.hidden) return true;
    return false;
  };

  DeviceWallProV12.prototype.setWallMode = function (mode) {
    var m = String(mode);
    if (m === "2" || m === "4") m = "2x2";
    if (m === "3" || m === "9") m = "3x3";
    if (WALL_MODES.indexOf(m) < 0) throw new Error("INVALID_WALL_MODE: " + mode);
    this._wallMode = m;
    this.render();
    return this._wallMode;
  };

  DeviceWallProV12.prototype.getWallMode = function () { return this._wallMode; };

  DeviceWallProV12.prototype.tickThumbnails = function () {
    if (this.isHiddenNow()) {
      this._pausedTicks += 1;
      return { ok: false, skipped: true, reason: "hidden", tickCount: this._tickCount, pausedTicks: this._pausedTicks };
    }
    this._tickCount += 1;
    this._lastTickAt = this._now();
    var targets = this.getWallDevices().filter(function (d) { return d.online; });
    var self = this;
    targets.forEach(function (d) {
      if (self._fetchThumbnail) {
        try {
          var r = self._fetchThumbnail(d.id);
          if (r && typeof r.then === "function") {
            r.then(function (url) { if (typeof url === "string") self.applyThumbnail(d.id, url); });
          } else if (typeof r === "string" && r) {
            self.applyThumbnail(d.id, r);
          }
        } catch (e) { /* one bad thumb must not kill the wall */ }
      }
    });
    if (this._onThumbnailRefresh) {
      try { this._onThumbnailRefresh({ tickCount: this._tickCount, deviceIds: targets.map(function (d) { return d.id; }), at: this._lastTickAt }); } catch (e2) { /* ignore */ }
    }
    // Cache-bust REST-polled thumbs for cards without a WS-pushed dataURL.
    if (this._root && !this._fetchThumbnail) this._refreshCardImages(targets);
    return { ok: true, skipped: false, refreshed: targets.length, tickCount: this._tickCount, pausedTicks: this._pausedTicks };
  };

  DeviceWallProV12.prototype._refreshCardImages = function (targets) {
    if (!this._root || !this._root.querySelectorAll) return;
    var self = this;
    var stamp = this._lastTickAt || this._now();
    var ids = {};
    (targets || []).forEach(function (d) { ids[d.id] = d; });
    this._root.querySelectorAll("[data-device-id]").forEach(function (card) {
      var id = card.getAttribute("data-device-id");
      var dev = ids[id];
      if (!dev) return;
      if (dev.thumbnail && String(dev.thumbnail).indexOf("data:") === 0) return;
      if (typeof self._fetchThumbnail === "function") return;
      var img = card.querySelector('[data-role="thumbnail"]');
      if (img) img.setAttribute("src", self.thumbnailUrl(id) + "?t=" + encodeURIComponent(String(stamp)));
    });
  };

  DeviceWallProV12.prototype.startWall = function () {
    if (this._timer != null) return this._timer;
    var self = this;
    this._timer = this._setInterval(function () { self.tickThumbnails(); }, this.thumbnailIntervalMs);
    return this._timer;
  };

  DeviceWallProV12.prototype.stopWall = function () {
    if (this._timer != null) { try { this._clearInterval(this._timer); } catch (e) { /* ignore */ } }
    this._timer = null;
  };

  DeviceWallProV12.prototype.isWallRunning = function () { return this._timer != null; };

  DeviceWallProV12.prototype.getState = function () {
    return {
      wallMode: this._wallMode,
      group: this._activeGroup,
      search: this._search,
      favorites: Array.from(this._favorites),
      aliases: Object.assign({}, this._aliases),
      notes: Object.assign({}, this._notes),
      groups: Object.assign({}, this._groups),
      groupsList: this.getGroups(),
      deviceCount: this._devices.size,
      visibleCount: this.getVisibleDevices().length,
      wallRunning: this.isWallRunning(),
      tickCount: this._tickCount,
      pausedTicks: this._pausedTicks,
      lastTickAt: this._lastTickAt,
    };
  };

  function el(doc, tag, cls, text) {
    var n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }

  DeviceWallProV12.prototype.mount = function (container) {
    var doc = this._doc;
    if (!doc || !container) throw new Error("DeviceWallProV12.mount requires a DOM document and container");
    var root = el(doc, "section", "yy12-device-wall-pro");
    root.setAttribute("data-wall-mode", this._wallMode);
    root.setAttribute("data-active-group", this._activeGroup);

    var toolbar = el(doc, "div", "yy12-wall-toolbar");
    var search = doc.createElement("input");
    search.type = "search";
    search.className = "yy12-wall-search";
    search.setAttribute("data-role", "search");
    search.setAttribute("placeholder", "Search devices…");
    if (this._search) search.value = this._search;
    var self = this;
    search.addEventListener("input", function () { self.setSearch(search.value); });
    toolbar.appendChild(search);

    var tabs = el(doc, "div", "yy12-wall-tabs");
    tabs.setAttribute("data-role", "group-tabs");
    toolbar.appendChild(tabs);

    var modes = el(doc, "div", "yy12-wall-modes");
    modes.setAttribute("data-role", "wall-modes");
    ["grid", "2x2", "3x3"].forEach(function (m) {
      var b = el(doc, "button", "yy12-wall-mode-btn", m === "grid" ? "Grid" : m);
      b.type = "button";
      b.setAttribute("data-wall-mode-btn", m);
      b.addEventListener("click", function () { self.setWallMode(m); });
      modes.appendChild(b);
    });
    toolbar.appendChild(modes);
    root.appendChild(toolbar);

    var grid = el(doc, "div", "yy12-wall-grid");
    grid.setAttribute("data-role", "wall-grid");
    root.appendChild(grid);

    this._root = root;
    this._container = container;
    container.appendChild(root);
    this.render();
    return root;
  };

  DeviceWallProV12.prototype._updateCardThumbnail = function (device) {
    if (!this._root || !this._root.querySelector) return;
    var card = this._root.querySelector('[data-device-id="' + device.id + '"]');
    if (!card) return;
    var img = card.querySelector('[data-role="thumbnail"]');
    if (img && device.thumbnail) img.setAttribute("src", device.thumbnail);
    var pill = card.querySelector('[data-role="rtt"]');
    if (pill) { pill.textContent = formatRtt(device.rttMs); pill.setAttribute("data-health", rttHealth(device.rttMs)); }
  };

  DeviceWallProV12.prototype.render = function () {
    if (!this._root || !this._doc) return null;
    var doc = this._doc;
    var self = this;
    this._root.setAttribute("data-wall-mode", this._wallMode);
    this._root.setAttribute("data-active-group", this._activeGroup);
    this._root.className = "yy12-device-wall-pro yy12-wall-mode-" + this._wallMode;

    var tabs = this._root.querySelector('[data-role="group-tabs"]');
    if (tabs) {
      while (tabs.firstChild) tabs.removeChild(tabs.firstChild);
      this.getGroups().forEach(function (g) {
        var label = g === "all" ? "All" : (g === "favorites" ? "Favorites" : g);
        var b = el(doc, "button", "yy12-group-tab" + (g === self._activeGroup ? " yy12-active" : ""), label);
        b.type = "button";
        b.setAttribute("data-group-tab", g);
        if (g === self._activeGroup) b.setAttribute("aria-pressed", "true");
        b.addEventListener("click", function () { self.setGroup(g); });
        tabs.appendChild(b);
      });
    }
    var modeBtns = this._root.querySelectorAll ? this._root.querySelectorAll("[data-wall-mode-btn]") : [];
    Array.prototype.forEach.call(modeBtns, function (b) {
      var active = b.getAttribute("data-wall-mode-btn") === self._wallMode;
      if (active) b.classList.add("yy12-active"); else b.classList.remove("yy12-active");
    });

    var grid = this._root.querySelector('[data-role="wall-grid"]');
    if (!grid) return this._root;
    while (grid.firstChild) grid.removeChild(grid.firstChild);
    grid.className = "yy12-wall-grid yy12-wall-grid-" + this._wallMode;

    var devices = this.getWallDevices();
    if (!devices.length) {
      grid.appendChild(el(doc, "div", "yy12-wall-empty", "No devices match this filter"));
      return this._root;
    }

    devices.forEach(function (d) {
      var meta = self.getMeta(d.id);
      var card = el(doc, "article", "yy12-device-card" + (d.online ? " yy12-online" : " yy12-offline"));
      card.setAttribute("data-device-id", d.id);
      card.setAttribute("data-online", d.online ? "true" : "false");

      var thumbWrap = el(doc, "div", "yy12-thumb-wrap");
      var img = doc.createElement("img");
      img.className = "yy12-thumb";
      img.setAttribute("data-role", "thumbnail");
      img.setAttribute("alt", meta.displayName + " desktop preview");
      if (d.thumbnail) img.setAttribute("src", d.thumbnail);
      else if (d.online && typeof self._fetchThumbnail !== "function") img.setAttribute("src", self.thumbnailUrl(d.id));
      thumbWrap.appendChild(img);
      var dot = el(doc, "span", "yy12-status-dot", "");
      dot.setAttribute("data-role", "status-dot");
      dot.setAttribute("data-status", d.online ? "online" : "offline");
      thumbWrap.appendChild(dot);
      var rtt = el(doc, "span", "yy12-rtt-pill", formatRtt(d.rttMs));
      rtt.setAttribute("data-role", "rtt");
      rtt.setAttribute("data-health", rttHealth(d.rttMs));
      thumbWrap.appendChild(rtt);
      var osBadge = el(doc, "span", "yy12-os-badge", osLabel(d.os));
      osBadge.setAttribute("data-role", "os-badge");
      osBadge.setAttribute("data-os", d.os);
      thumbWrap.appendChild(osBadge);
      card.appendChild(thumbWrap);

      var body = el(doc, "div", "yy12-device-body");
      var titleRow = el(doc, "div", "yy12-device-title-row");
      var nameEl = el(doc, "span", "yy12-device-name", meta.displayName);
      nameEl.setAttribute("data-role", "device-name");
      titleRow.appendChild(nameEl);
      var fav = el(doc, "button", "yy12-fav-btn" + (meta.favorite ? " yy12-favorited" : ""), meta.favorite ? "★" : "☆");
      fav.type = "button";
      fav.setAttribute("data-role", "favorite-toggle");
      fav.setAttribute("data-device-id", d.id);
      fav.setAttribute("aria-label", meta.favorite ? "Unfavorite device" : "Favorite device");
      fav.setAttribute("aria-pressed", meta.favorite ? "true" : "false");
      fav.addEventListener("click", function () { self.toggleFavorite(d.id); });
      titleRow.appendChild(fav);
      body.appendChild(titleRow);

      if (meta.alias && meta.alias !== d.name) {
        body.appendChild(el(doc, "div", "yy12-device-alias", meta.alias));
      }
      var sub = el(doc, "div", "yy12-device-sub", d.id);
      sub.setAttribute("data-role", "device-id");
      sub.textContent = d.id;
      body.appendChild(sub);
      if (meta.note) {
        var noteEl = el(doc, "div", "yy12-device-note", meta.note);
        noteEl.setAttribute("data-role", "device-note-display");
        body.appendChild(noteEl);
      }

      var aliasInput = doc.createElement("input");
      aliasInput.type = "text";
      aliasInput.className = "yy12-alias-input";
      aliasInput.setAttribute("data-role", "alias-input");
      aliasInput.setAttribute("data-device-id", d.id);
      aliasInput.setAttribute("placeholder", "Custom alias…");
      aliasInput.value = meta.alias || "";
      aliasInput.addEventListener("change", function () { self.setAlias(d.id, aliasInput.value); });
      body.appendChild(aliasInput);

      var noteInput = doc.createElement("input");
      noteInput.type = "text";
      noteInput.className = "yy12-note-input";
      noteInput.setAttribute("data-role", "note-input");
      noteInput.setAttribute("data-device-id", d.id);
      noteInput.setAttribute("placeholder", "Device notes…");
      noteInput.value = meta.note || "";
      noteInput.addEventListener("change", function () { self.setNote(d.id, noteInput.value); });
      body.appendChild(noteInput);

      var actions = el(doc, "div", "yy12-device-actions");
      var control = el(doc, "button", "yy12-control-btn", "Instant Control");
      control.type = "button";
      control.setAttribute("data-role", "instant-control");
      control.setAttribute("data-device-id", d.id);
      if (!d.online) { control.disabled = true; control.setAttribute("aria-disabled", "true"); }
      control.addEventListener("click", function () { self.instantControl(d.id); });
      actions.appendChild(control);

      var wol = el(doc, "button", "yy12-wol-btn", "Wake (WOL)");
      wol.type = "button";
      wol.setAttribute("data-role", "wol");
      wol.setAttribute("data-device-id", d.id);
      if (d.online) { wol.disabled = true; wol.setAttribute("aria-disabled", "true"); }
      wol.addEventListener("click", function () { self.wake(d.id); });
      actions.appendChild(wol);
      body.appendChild(actions);
      card.appendChild(body);
      grid.appendChild(card);
    });
    return this._root;
  };

  DeviceWallProV12.prototype.destroy = function () {
    this.stopWall();
    if (this._root && this._root.parentNode) this._root.parentNode.removeChild(this._root);
    this._root = null;
  };

  return {
    DeviceWallProV12: DeviceWallProV12,
    STORAGE_KEY: STORAGE_KEY,
    WALL_MODES: WALL_MODES.slice(),
    DEFAULT_THUMB_INTERVAL_MS: DEFAULT_THUMB_INTERVAL_MS,
    normalizeDevice: normalizeDevice,
    filterDevices: filterDevices,
    formatRtt: formatRtt,
    rttHealth: rttHealth,
    osLabel: osLabel,
    thumbnailUrl: function (id) { return "/api/v1/devices/" + encodeURIComponent(String(id)) + "/thumbnail"; },
  };
});
