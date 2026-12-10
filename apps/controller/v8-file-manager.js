/* YoYoRemote controller — v8 Dual-Pane Remote File Manager + Transfer Queue.
 *
 * Zero bundler, UMD-style (v7 house pattern): classic <script> safe
 * (window.YoYoFileManagerV8), CJS module.exports, ES-module import safe:
 *   - RemoteFileManagerUI  dual-pane (Local/Remote) browser: breadcrumb bar,
 *                          `..` parent navigation, sortable (name/size/mtime,
 *                          dirs-first) file/dir lists with size/mtime/icons,
 *                          New Folder / Rename / Delete emitting fs.* WS
 *                          messages, Transfer Queue Panel (parallel streams,
 *                          progress bars, pause/resume/cancel), speed-limit
 *                          selector (Unlimited / 1 MB/s / 5 MB/s / 20 MB/s)
 *                          and conflict-policy selector
 *                          (overwrite / skip / rename / resume).
 *   - SPEED_LIMITS / CONFLICT_POLICIES / formatSize / formatSpeed helpers.
 *
 * Emitted messages follow packages/protocol/src/v8-types.ts (v:1):
 *   fs.list {roomId,path,pane}            fs.mkdir {roomId,path,recursive,pane}
 *   fs.rename {roomId,from,to,pane}       fs.remove {roomId,path,recursive,pane}
 *   file.transfer.config {roomId,conflictPolicy,maxBytesPerSec,parallelStreams}
 *   file.pause / file.resume / file.cancel {roomId,transferId}
 * (`pane: "local"|"remote"` is an extra routing hint for local-pane actions;
 * protocol validators ignore unknown fields.)
 *
 * Every mount point is optional: a missing containerEl degrades to a silent
 * state-only component. Rendering is strictly textContent-based (XSS safe).
 */
(function (root, factory) {
  "use strict";
  var api = null;
  if (typeof module === "object" && module.exports) {
    api = factory();
    module.exports = api;
  }
  if (!api) api = factory();
  if (root) root.YoYoFileManagerV8 = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

var SPEED_LIMITS = [
  { id: "unlimited", label: "Unlimited", bps: 0 },
  { id: "1mb", label: "1 MB/s", bps: 1000000 },
  { id: "5mb", label: "5 MB/s", bps: 5000000 },
  { id: "20mb", label: "20 MB/s", bps: 20000000 },
];

var CONFLICT_POLICIES = ["overwrite", "skip", "rename", "resume"];

/* ------------------------------------------------------------------ */
/* Small shared helpers (mirrors the v7 zero-build controller style) */
/* ------------------------------------------------------------------ */

function docOf(opts) {
  if (opts && opts.doc) return opts.doc;
  if (opts && opts.containerEl && opts.containerEl.ownerDocument) return opts.containerEl.ownerDocument;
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

function off(el, ev, fn) {
  if (el && typeof el.removeEventListener === "function" && fn) el.removeEventListener(ev, fn);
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

function numOr(value, fallback) {
  var n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampInt(value, min, max, fallback) {
  var n = Math.round(Number(value));
  if (!Number.isFinite(n)) n = fallback;
  if (n < min) n = min;
  if (n > max) n = max;
  return n;
}

/* Walk up from `el` (inclusive) to `stopEl` (inclusive) for the first node
 * satisfying `test`. Returns null when nothing matches. */
function closestUp(el, test, stopEl) {
  var node = el;
  while (node) {
    if (typeof node.getAttribute === "function" && test(node)) return node;
    if (node === stopEl) break;
    node = node.parentNode;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Path utils (POSIX + drive-letter aware)                            */
/* ------------------------------------------------------------------ */

function normalizePath(p) {
  var s = String(p == null ? "" : p).replace(/\\/g, "/");
  if (s === "") return "/";
  var isDrive = /^[A-Za-z]:\//.test(s);
  if (!isDrive && s.charAt(0) !== "/") s = "/" + s;
  while (s.length > 1 && s.charAt(s.length - 1) === "/") s = s.slice(0, -1);
  return s;
}

function rootOf(p) {
  var s = normalizePath(p);
  return /^[A-Za-z]:\//.test(s) ? s.slice(0, 3) : "/";
}

function parentPath(p) {
  var s = normalizePath(p);
  var root = rootOf(s);
  if (s === root) return s;
  var idx = s.lastIndexOf("/");
  if (idx < 0) return root;
  var par = s.slice(0, idx);
  if (par === "") return root;
  if (/^[A-Za-z]:$/.test(par)) return par + "/";
  return par;
}

function joinPath(base, name) {
  var b = normalizePath(base);
  var n = String(name == null ? "" : name).replace(/^\/+/, "");
  if (b === rootOf(b)) return b + n;
  return b + "/" + n;
}

function breadcrumbSegments(p) {
  var s = normalizePath(p);
  var root = rootOf(s);
  var segs = [{ label: root, path: root }];
  var rest = s.slice(root.length);
  if (rest) {
    var parts = rest.split("/").filter(function (x) { return x.length > 0; });
    var cur = root;
    for (var i = 0; i < parts.length; i++) {
      cur = joinPath(cur, parts[i]);
      segs.push({ label: parts[i], path: cur });
    }
  }
  return segs;
}

/* ------------------------------------------------------------------ */
/* Formatting                                                         */
/* ------------------------------------------------------------------ */

function formatSize(bytes) {
  var n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) n = 0;
  if (n < 1024) return Math.round(n) + " B";
  var units = ["KB", "MB", "GB", "TB"];
  var v = n;
  var i = -1;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return v.toFixed(1) + " " + units[i];
}

function formatSpeed(bps) {
  return formatSize(bps) + "/s";
}

function formatMtime(ms) {
  var n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "--";
  var d = new Date(n);
  if (isNaN(d.getTime())) return "--";
  var iso = d.toISOString();
  return iso.slice(0, 10) + " " + iso.slice(11, 16);
}

function iconFor(entry) {
  return entry && entry.isDir ? "\u{1F4C1}" : "\u{1F4C4}"; // folder / page glyphs
}

function renamedDefaultName(entry) {
  var name = String((entry && entry.name) || "");
  var idx = name.lastIndexOf(".");
  if (idx > 0) return name.slice(0, idx) + " (renamed)" + name.slice(idx);
  return name + " (renamed)";
}

/* ------------------------------------------------------------------ */
/* Entry normalisation + sorting (dirs first, then chosen key)        */
/* ------------------------------------------------------------------ */

function normalizeEntry(entry, basePath) {
  var e = entry && typeof entry === "object" ? entry : {};
  var name = e.name != null ? String(e.name) : "";
  var path = e.path != null && String(e.path) !== ""
    ? normalizePath(String(e.path))
    : joinPath(basePath || "/", name);
  var size = Number(e.size);
  if (!Number.isFinite(size) || size < 0) size = 0;
  var mtime = Number(e.mtime);
  return {
    name: name,
    path: path,
    isDir: e.isDir === true || e.isDirectory === true,
    size: size,
    mtime: Number.isFinite(mtime) && mtime > 0 ? mtime : undefined,
  };
}

function sortEntries(entries, sortKey, sortDir) {
  var arr = (entries || []).slice();
  arr.sort(function (a, b) {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1; // dirs first, always
    var cmp = 0;
    if (sortKey === "size") cmp = a.size - b.size;
    else if (sortKey === "mtime") cmp = (a.mtime || 0) - (b.mtime || 0);
    else cmp = a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    return cmp * sortDir;
  });
  return arr;
}

function resolveSend(opts) {
  if (!opts) return null;
  if (typeof opts.send === "function") return opts.send;
  if (typeof opts.onSend === "function") return opts.onSend;
  var h = opts.hooks;
  if (h) {
    if (typeof h.send === "function") return h.send;
    if (typeof h.onSend === "function") return h.onSend;
    if (typeof h.onMessage === "function") return h.onMessage;
  }
  return null;
}

function speedLimitById(id) {
  for (var i = 0; i < SPEED_LIMITS.length; i++) {
    if (SPEED_LIMITS[i].id === id) return SPEED_LIMITS[i].bps;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* RemoteFileManagerUI                                                */
/* ------------------------------------------------------------------ */

function makePane(id, path, entries) {
  var p = normalizePath(path == null || path === "" ? "/" : path);
  return {
    id: id,
    path: p,
    entries: (entries || []).map(function (e) { return normalizeEntry(e, p); }),
    selectedPath: null,
    sortKey: "name",
    sortDir: 1,
  };
}

function RemoteFileManagerUI(opts) {
  var o = opts || {};
  this.doc = docOf(o);
  this.containerEl = o.containerEl || null;
  this.roomId = o.roomId != null && String(o.roomId) !== "" ? String(o.roomId) : "room-1";
  this.hooks = o.hooks || {};
  this.sendHook = resolveSend(o);
  this.parallelStreams = clampInt(o.parallelStreams, 1, 16, 4);

  var bps = resolveSpeedInput(o.speedLimitBps != null ? o.speedLimitBps : o.speedLimit);
  this.speedLimitBps = bps == null ? 0 : bps;
  this.conflictPolicy = CONFLICT_POLICIES.indexOf(o.conflictPolicy) >= 0 ? o.conflictPolicy : "overwrite";
  this.activePane = o.activePane === "local" ? "local" : "remote";

  this.panes = {
    local: makePane("local", o.localPath, o.localEntries),
    remote: makePane("remote", o.remotePath, o.remoteEntries),
  };
  this.transfers = [];
  this._transferSeq = 0;

  this.rootEl = null;
  this._paneEls = {};
  this._onClick = null;
  this._onChange = null;

  this._build();
}

function resolveSpeedInput(value) {
  if (value == null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.floor(value);
  }
  var s = String(value);
  var byId = speedLimitById(s);
  if (byId != null) return byId;
  var n = Number(s);
  if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  return null;
}

RemoteFileManagerUI.prototype._send = function (msg) {
  if (typeof this.sendHook === "function") this.sendHook(msg);
};

RemoteFileManagerUI.prototype._emitConfig = function () {
  this._send({
    v: 1,
    type: "file.transfer.config",
    roomId: this.roomId,
    conflictPolicy: this.conflictPolicy,
    maxBytesPerSec: this.speedLimitBps,
    parallelStreams: this.parallelStreams,
  });
};

RemoteFileManagerUI.prototype._requestList = function (paneId) {
  var pane = this.panes[paneId];
  if (!pane) return;
  this._send({ v: 1, type: "fs.list", roomId: this.roomId, path: pane.path, pane: paneId });
};

/* ------------------------- construction ------------------------- */

RemoteFileManagerUI.prototype._build = function () {
  var doc = this.doc;
  if (!doc || !this.containerEl) return;

  clear(this.containerEl);

  var root = elOf(doc, "div", "fm-root");
  if (!root) return;
  setAttr(root, "data-file-manager", "1");
  this.rootEl = root;

  /* Toolbar: CRUD actions + speed-limit / conflict-policy selectors. */
  var toolbar = elOf(doc, "div", "fm-toolbar");
  var actions = [
    ["new-folder", "New Folder"],
    ["rename", "Rename"],
    ["delete", "Delete"],
    ["refresh", "Refresh"],
  ];
  for (var i = 0; i < actions.length; i++) {
    var btn = elOf(doc, "button", "fm-action-btn", actions[i][1]);
    if (!btn) continue;
    btn.type = "button";
    setAttr(btn, "data-action", actions[i][0]);
    toolbar.appendChild(btn);
  }

  var speedLabel = elOf(doc, "span", "fm-toolbar-label", "Speed limit");
  var speedSel = elOf(doc, "select", "fm-speed-limit");
  setAttr(speedSel, "data-speed-limit", "1");
  for (var s = 0; s < SPEED_LIMITS.length; s++) {
    var so = elOf(doc, "option", null, SPEED_LIMITS[s].label);
    so.value = String(SPEED_LIMITS[s].bps);
    setAttr(so, "data-speed-id", SPEED_LIMITS[s].id);
    speedSel.appendChild(so);
  }
  speedSel.value = String(this.speedLimitBps);

  var conflictLabel = elOf(doc, "span", "fm-toolbar-label", "On conflict");
  var conflictSel = elOf(doc, "select", "fm-conflict-policy");
  setAttr(conflictSel, "data-conflict-policy", "1");
  for (var c = 0; c < CONFLICT_POLICIES.length; c++) {
    var co = elOf(doc, "option", null, CONFLICT_POLICIES[c]);
    co.value = CONFLICT_POLICIES[c];
    conflictSel.appendChild(co);
  }
  conflictSel.value = this.conflictPolicy;

  toolbar.appendChild(speedLabel);
  toolbar.appendChild(speedSel);
  toolbar.appendChild(conflictLabel);
  toolbar.appendChild(conflictSel);
  this.speedSelectEl = speedSel;
  this.conflictSelectEl = conflictSel;

  /* Dual panes. */
  var panesWrap = elOf(doc, "div", "fm-panes");
  var titles = { local: "Local", remote: "Remote" };
  var paneIds = ["local", "remote"];
  for (var p = 0; p < paneIds.length; p++) {
    var pid = paneIds[p];
    var pane = this.panes[pid];

    var paneEl = elOf(doc, "section", "fm-pane");
    setAttr(paneEl, "data-pane", pid);
    setAttr(paneEl, "data-path", pane.path);

    var head = elOf(doc, "div", "fm-pane-head");
    var title = elOf(doc, "span", "fm-pane-title", titles[pid]);
    var pathEl = elOf(doc, "span", "fm-pane-path", pane.path);
    setAttr(pathEl, "data-pane-path", pid);
    head.appendChild(title);
    head.appendChild(pathEl);
    paneEl.appendChild(head);

    var crumb = elOf(doc, "nav", "fm-breadcrumb");
    setAttr(crumb, "data-breadcrumb", pid);
    paneEl.appendChild(crumb);

    var sortHead = elOf(doc, "div", "fm-row fm-head");
    var sortCols = [["name", "Name"], ["size", "Size"], ["mtime", "Modified"]];
    for (var k = 0; k < sortCols.length; k++) {
      var sb = elOf(doc, "button", "fm-sort-btn", sortCols[k][1]);
      sb.type = "button";
      setAttr(sb, "data-sort", sortCols[k][0]);
      setAttr(sb, "data-pane", pid);
      sortHead.appendChild(sb);
    }
    paneEl.appendChild(sortHead);

    var list = elOf(doc, "div", "fm-list");
    setAttr(list, "data-list", pid);
    paneEl.appendChild(list);

    panesWrap.appendChild(paneEl);
    this._paneEls[pid] = {
      root: paneEl,
      pathEl: pathEl,
      breadcrumbEl: crumb,
      listEl: list,
      sortHeadEl: sortHead,
    };
  }

  /* Transfer queue panel. */
  var transfers = elOf(doc, "div", "fm-transfers");
  setAttr(transfers, "data-transfer-queue", "1");
  var tHead = elOf(doc, "div", "fm-transfers-head");
  var tTitle = elOf(doc, "span", "fm-transfers-title", "Transfer Queue");
  var tCount = elOf(doc, "span", "fm-transfers-count", "0");
  setAttr(tCount, "data-transfer-count", "1");
  tHead.appendChild(tTitle);
  tHead.appendChild(tCount);
  transfers.appendChild(tHead);
  var tList = elOf(doc, "div", "fm-transfer-list");
  setAttr(tList, "data-transfer-list", "1");
  transfers.appendChild(tList);
  this.transferListEl = tList;
  this.transferCountEl = tCount;

  root.appendChild(toolbar);
  root.appendChild(panesWrap);
  root.appendChild(transfers);
  this.containerEl.appendChild(root);

  var self = this;
  this._onClick = function (ev) { self._handleClick(ev); };
  this._onChange = function (ev) { self._handleChange(ev); };
  on(root, "click", this._onClick);
  on(root, "change", this._onChange);

  this._render();
};

/* ------------------------- rendering ------------------------- */

RemoteFileManagerUI.prototype._render = function () {
  this._renderPane("local");
  this._renderPane("remote");
  this._renderTransfers();
  if (this.speedSelectEl) this.speedSelectEl.value = String(this.speedLimitBps);
  if (this.conflictSelectEl) this.conflictSelectEl.value = this.conflictPolicy;
};

RemoteFileManagerUI.prototype._renderPane = function (paneId) {
  var pane = this.panes[paneId];
  var refs = this._paneEls[paneId];
  if (!pane || !refs) return;
  var doc = this.doc;

  setAttr(refs.root, "data-path", pane.path);
  var isActive = this.activePane === paneId;
  setAttr(refs.root, "data-active", isActive ? "1" : "0");
  if (refs.root.classList) refs.root.classList.toggle("active", isActive);
  if (refs.pathEl) refs.pathEl.textContent = pane.path;

  /* Sort header state. */
  if (refs.sortHeadEl && typeof refs.sortHeadEl.querySelectorAll === "function") {
    var sortBtns = refs.sortHeadEl.querySelectorAll("[data-sort]");
    var labels = { name: "Name", size: "Size", mtime: "Modified" };
    for (var i = 0; i < sortBtns.length; i++) {
      var key = sortBtns[i].getAttribute("data-sort");
      var active = key === pane.sortKey;
      setAttr(sortBtns[i], "data-sort-active", active ? pane.sortDir : "0");
      sortBtns[i].textContent = labels[key] + (active ? (pane.sortDir === 1 ? " \u2191" : " \u2193") : "");
      if (sortBtns[i].classList) sortBtns[i].classList.toggle("active", active);
    }
  }

  /* Breadcrumb bar. */
  clear(refs.breadcrumbEl);
  var segs = breadcrumbSegments(pane.path);
  for (var s = 0; s < segs.length; s++) {
    if (s > 0) {
      var sep = elOf(doc, "span", "fm-crumb-sep", "/");
      if (sep) refs.breadcrumbEl.appendChild(sep);
    }
    var segBtn = elOf(doc, "button", "fm-crumb", segs[s].label);
    if (!segBtn) continue;
    segBtn.type = "button";
    setAttr(segBtn, "data-crumb-path", segs[s].path);
    setAttr(segBtn, "data-pane", paneId);
    refs.breadcrumbEl.appendChild(segBtn);
  }

  /* File/dir list with `..` parent row. */
  clear(refs.listEl);
  if (pane.path !== rootOf(pane.path)) {
    var parentRow = elOf(doc, "button", "fm-row fm-parent", "..");
    parentRow.type = "button";
    setAttr(parentRow, "data-action", "parent");
    setAttr(parentRow, "data-pane", paneId);
    setAttr(parentRow, "data-path", parentPath(pane.path));
    refs.listEl.appendChild(parentRow);
  }

  var sorted = sortEntries(pane.entries, pane.sortKey, pane.sortDir);
  for (var r = 0; r < sorted.length; r++) {
    var entry = sorted[r];
    var row = elOf(doc, "div", "fm-row");
    setAttr(row, "data-path", entry.path);
    setAttr(row, "data-is-dir", entry.isDir ? "1" : "0");
    var selected = pane.selectedPath === entry.path;
    setAttr(row, "data-selected", selected ? "1" : "0");
    if (row.classList) row.classList.toggle("active", selected);
    setAttr(row, "data-pane", paneId);
    setAttr(row, "title", entry.path);

    var icon = elOf(doc, "span", "fm-icon", iconFor(entry));
    var nameEl = elOf(doc, "span", "fm-name", entry.name); // textContent — XSS safe
    var sizeEl = elOf(doc, "span", "fm-size", entry.isDir ? "\u2014" : formatSize(entry.size));
    var mtimeEl = elOf(doc, "span", "fm-mtime", formatMtime(entry.mtime));
    if (icon) row.appendChild(icon);
    if (nameEl) row.appendChild(nameEl);
    if (sizeEl) row.appendChild(sizeEl);
    if (mtimeEl) row.appendChild(mtimeEl);
    refs.listEl.appendChild(row);
  }
};

function transferPercent(t) {
  if (t.state === "done") return 100;
  if (!(t.size > 0)) return 0;
  var pct = (t.transferred / t.size) * 100;
  if (pct < 0) pct = 0;
  if (pct > 100) pct = 100;
  return Math.round(pct);
}

RemoteFileManagerUI.prototype._renderTransfers = function () {
  if (!this.transferListEl) return;
  var doc = this.doc;
  if (this.transferCountEl) this.transferCountEl.textContent = String(this.transfers.length);
  clear(this.transferListEl);

  if (this.transfers.length === 0) {
    var empty = elOf(doc, "div", "fm-transfers-empty", "No transfers");
    if (empty) this.transferListEl.appendChild(empty);
    return;
  }

  for (var i = 0; i < this.transfers.length; i++) {
    var t = this.transfers[i];
    var pct = transferPercent(t);

    var row = elOf(doc, "div", "fm-transfer");
    setAttr(row, "data-transfer-id", t.transferId);
    setAttr(row, "data-state", t.state);
    setAttr(row, "data-progress", pct);

    var nameEl = elOf(doc, "span", "fm-transfer-name", t.name); // textContent — XSS safe
    if (nameEl) row.appendChild(nameEl);

    var barWrap = elOf(doc, "div", "fm-progress");
    var bar = elOf(doc, "div", "fm-progress-bar");
    if (bar && bar.style) bar.style.width = pct + "%";
    setAttr(bar, "data-progress-bar", t.transferId);
    if (barWrap && bar) barWrap.appendChild(bar);
    if (barWrap) row.appendChild(barWrap);

    var pctEl = elOf(doc, "span", "fm-transfer-pct", pct + "%");
    if (pctEl) row.appendChild(pctEl);
    var speedEl = elOf(doc, "span", "fm-transfer-speed", formatSpeed(t.speedBps));
    if (speedEl) row.appendChild(speedEl);
    var streamsEl = elOf(doc, "span", "fm-transfer-streams", t.streams + " stream" + (t.streams === 1 ? "" : "s"));
    if (streamsEl) row.appendChild(streamsEl);
    var stateEl = elOf(doc, "span", "fm-transfer-state", t.state);
    if (stateEl) row.appendChild(stateEl);

    var btnDefs = [
      ["pause", "Pause", t.state === "active" || t.state === "queued"],
      ["resume", "Resume", t.state === "paused"],
      ["cancel", "Cancel", !(t.state === "done" || t.state === "canceled")],
    ];
    for (var b = 0; b < btnDefs.length; b++) {
      var btn = elOf(doc, "button", "fm-transfer-btn", btnDefs[b][1]);
      if (!btn) continue;
      btn.type = "button";
      setAttr(btn, "data-transfer-action", btnDefs[b][0]);
      setAttr(btn, "data-transfer-id", t.transferId);
      if (!btnDefs[b][2]) {
        btn.disabled = true;
        setAttr(btn, "disabled", "");
      }
      row.appendChild(btn);
    }

    this.transferListEl.appendChild(row);
  }
};

/* ------------------------- interaction ------------------------- */

RemoteFileManagerUI.prototype._handleClick = function (ev) {
  if (!ev || !ev.target || !this.rootEl) return;
  var target = ev.target;
  var root = this.rootEl;

  /* Transfer row buttons first (they live outside panes). */
  var tBtn = closestUp(target, function (n) { return n.getAttribute("data-transfer-action") != null; }, root);
  if (tBtn) {
    var action = tBtn.getAttribute("data-transfer-action");
    var tid = tBtn.getAttribute("data-transfer-id");
    if (action === "pause") this.pauseTransfer(tid);
    else if (action === "resume") this.resumeTransfer(tid);
    else if (action === "cancel") this.cancelTransfer(tid);
    return;
  }

  var sortBtn = closestUp(target, function (n) { return n.getAttribute("data-sort") != null; }, root);
  if (sortBtn) {
    this.cycleSort(sortBtn.getAttribute("data-pane") || this.activePane, sortBtn.getAttribute("data-sort"));
    return;
  }

  var crumb = closestUp(target, function (n) { return n.getAttribute("data-crumb-path") != null; }, root);
  if (crumb) {
    this.navigate(crumb.getAttribute("data-pane") || this.activePane, crumb.getAttribute("data-crumb-path"));
    return;
  }

  var actionEl = closestUp(target, function (n) { return n.getAttribute("data-action") != null; }, root);
  if (actionEl) {
    var act = actionEl.getAttribute("data-action");
    if (act === "parent") {
      var pp = actionEl.getAttribute("data-pane") || this.activePane;
      this.navigate(pp, parentPath(this.panes[pp] ? this.panes[pp].path : "/"));
      return;
    }
    if (act === "new-folder") { this.createFolder(); return; }
    if (act === "rename") { this.renameSelected(); return; }
    if (act === "delete") { this.deleteSelected(); return; }
    if (act === "refresh") { this.refresh(); return; }
  }

  var row = closestUp(target, function (n) { return n.getAttribute("data-path") != null && n.getAttribute("data-action") == null; }, root);
  if (row) {
    var paneId = row.getAttribute("data-pane") || this.activePane;
    var path = row.getAttribute("data-path");
    var pane = this.panes[paneId];
    var entry = null;
    if (pane) {
      for (var i = 0; i < pane.entries.length; i++) {
        if (pane.entries[i].path === path) { entry = pane.entries[i]; break; }
      }
    }
    if (entry && entry.isDir) this.navigate(paneId, entry.path);
    else this.selectEntry(paneId, path);
  }
};

RemoteFileManagerUI.prototype._handleChange = function (ev) {
  if (!ev || !ev.target || !this.rootEl) return;
  var target = ev.target;
  if (target.getAttribute && target.getAttribute("data-speed-limit") != null) {
    this.setSpeedLimit(target.value);
  } else if (target.getAttribute && target.getAttribute("data-conflict-policy") != null) {
    this.setConflictPolicy(target.value);
  }
};

/* ------------------------- browsing API ------------------------- */

RemoteFileManagerUI.prototype.navigate = function (paneId, path) {
  var pane = this.panes[paneId];
  if (!pane || path == null) return null;
  pane.path = normalizePath(String(path));
  pane.entries = []; // host feeds the fresh listing via setEntries()/handleMessage()
  pane.selectedPath = null;
  this.activePane = paneId;
  this._renderPane(paneId);
  this._requestList(paneId);
  if (typeof this.hooks.onNavigate === "function") this.hooks.onNavigate(paneId, pane.path);
  return pane.path;
};

RemoteFileManagerUI.prototype.setEntries = function (paneId, path, entries) {
  var pane = this.panes[paneId];
  if (!pane) return false;
  if (path != null && String(path) !== "") pane.path = normalizePath(String(path));
  var list = Array.isArray(entries) ? entries : [];
  pane.entries = list.map(function (e) { return normalizeEntry(e, pane.path); });
  if (pane.selectedPath && !pane.entries.some(function (e) { return e.path === pane.selectedPath; })) {
    pane.selectedPath = null;
  }
  this._renderPane(paneId);
  return true;
};

RemoteFileManagerUI.prototype.selectEntry = function (paneId, path) {
  var pane = this.panes[paneId];
  if (!pane || path == null) return false;
  this.activePane = paneId;
  pane.selectedPath = String(path);
  this._renderPane(paneId);
  return true;
};

RemoteFileManagerUI.prototype.cycleSort = function (paneId, key) {
  var pane = this.panes[paneId];
  if (!pane) return false;
  if (key !== "name" && key !== "size" && key !== "mtime") return false;
  if (pane.sortKey === key) pane.sortDir = pane.sortDir === 1 ? -1 : 1;
  else { pane.sortKey = key; pane.sortDir = 1; }
  this.activePane = paneId;
  this._renderPane(paneId);
  return true;
};

RemoteFileManagerUI.prototype.refresh = function (paneId) {
  if (paneId === "local" || paneId === "remote") {
    this._requestList(paneId);
    return;
  }
  this._requestList("local");
  this._requestList("remote");
};

/* ------------------------- CRUD actions ------------------------- */

RemoteFileManagerUI.prototype._activePane = function () {
  return this.panes[this.activePane] || this.panes.remote;
};

RemoteFileManagerUI.prototype._selectedEntry = function () {
  var pane = this._activePane();
  if (!pane || !pane.selectedPath) return null;
  for (var i = 0; i < pane.entries.length; i++) {
    if (pane.entries[i].path === pane.selectedPath) return pane.entries[i];
  }
  return null;
};

RemoteFileManagerUI.prototype.createFolder = function (name) {
  var pane = this._activePane();
  if (!pane) return null;
  var base = name != null && String(name).trim() !== "" ? String(name).trim() : "New Folder";
  var candidate = base;
  var n = 2;
  var taken = {};
  pane.entries.forEach(function (e) { taken[e.name] = true; taken[e.path] = true; });
  while (taken[candidate] || taken[joinPath(pane.path, candidate)]) {
    candidate = base + " " + n;
    n += 1;
  }
  var path = joinPath(pane.path, candidate);
  this._send({ v: 1, type: "fs.mkdir", roomId: this.roomId, path: path, recursive: false, pane: pane.id });
  return path;
};

RemoteFileManagerUI.prototype.renameSelected = function (newName) {
  var pane = this._activePane();
  var entry = this._selectedEntry();
  if (!pane || !entry) return null;
  var name = newName != null && String(newName).trim() !== "" ? String(newName).trim() : renamedDefaultName(entry);
  var to = joinPath(parentPath(entry.path), name);
  this._send({ v: 1, type: "fs.rename", roomId: this.roomId, from: entry.path, to: to, pane: pane.id });
  return to;
};

RemoteFileManagerUI.prototype.deleteSelected = function () {
  var pane = this._activePane();
  var entry = this._selectedEntry();
  if (!pane || !entry) return null;
  this._send({
    v: 1, type: "fs.remove", roomId: this.roomId, path: entry.path,
    recursive: entry.isDir, pane: pane.id,
  });
  return entry.path;
};

/* ------------------------- transfer queue ------------------------- */

function normalizeTransfer(t, seq) {
  var o = t && typeof t === "object" ? t : {};
  var id = o.transferId != null && String(o.transferId) !== ""
    ? String(o.transferId)
    : (o.id != null && String(o.id) !== "" ? String(o.id) : "tx-" + seq);
  var size = numOr(o.size, 0);
  if (size < 0) size = 0;
  var transferred = numOr(o.transferred, 0);
  if (transferred < 0) transferred = 0;
  if (size > 0 && transferred > size) transferred = size;
  var speed = numOr(o.speedBps, 0);
  if (speed < 0) speed = 0;
  var states = ["queued", "active", "paused", "done", "error", "canceled"];
  return {
    transferId: id,
    name: o.name != null && String(o.name) !== "" ? String(o.name) : id,
    direction: o.direction === "download" ? "download" : "upload",
    size: size,
    transferred: transferred,
    speedBps: speed,
    state: states.indexOf(o.state) >= 0 ? o.state : "active",
    streams: clampInt(o.streams != null ? o.streams : o.parallelStreams, 1, 16, 4),
  };
}

RemoteFileManagerUI.prototype._findTransfer = function (transferId) {
  if (transferId == null) return null;
  var id = String(transferId);
  for (var i = 0; i < this.transfers.length; i++) {
    if (this.transfers[i].transferId === id) return this.transfers[i];
  }
  return null;
};

RemoteFileManagerUI.prototype.addTransfer = function (transfer) {
  this._transferSeq += 1;
  var normalized = normalizeTransfer(transfer, this._transferSeq);
  var existing = this._findTransfer(normalized.transferId);
  if (existing) {
    // Re-adding an id acts as an upsert.
    var idx = this.transfers.indexOf(existing);
    this.transfers[idx] = normalized;
  } else {
    this.transfers.push(normalized);
  }
  this._renderTransfers();
  return Object.assign({}, normalized);
};

RemoteFileManagerUI.prototype.updateTransfer = function (transferId, patch) {
  var t = this._findTransfer(transferId);
  if (!t || !patch || typeof patch !== "object") return null;
  if (patch.name != null) t.name = String(patch.name);
  if (patch.direction === "upload" || patch.direction === "download") t.direction = patch.direction;
  if (patch.size != null) t.size = Math.max(0, numOr(patch.size, t.size));
  if (patch.transferred != null) {
    t.transferred = Math.max(0, numOr(patch.transferred, t.transferred));
    if (t.size > 0 && t.transferred > t.size) t.transferred = t.size;
  }
  if (patch.speedBps != null) t.speedBps = Math.max(0, numOr(patch.speedBps, t.speedBps));
  if (patch.state != null) t.state = String(patch.state);
  if (patch.streams != null || patch.parallelStreams != null) {
    t.streams = clampInt(patch.streams != null ? patch.streams : patch.parallelStreams, 1, 16, t.streams);
  }
  this._renderTransfers();
  return Object.assign({}, t);
};

RemoteFileManagerUI.prototype.removeTransfer = function (transferId) {
  var t = this._findTransfer(transferId);
  if (!t) return false;
  this.transfers.splice(this.transfers.indexOf(t), 1);
  this._renderTransfers();
  return true;
};

RemoteFileManagerUI.prototype.pauseTransfer = function (transferId) {
  var t = this._findTransfer(transferId);
  if (!t || t.state === "paused" || t.state === "done" || t.state === "canceled") return null;
  t.state = "paused";
  t.speedBps = 0;
  this._send({ v: 1, type: "file.pause", roomId: this.roomId, transferId: t.transferId });
  this._renderTransfers();
  return Object.assign({}, t);
};

RemoteFileManagerUI.prototype.resumeTransfer = function (transferId) {
  var t = this._findTransfer(transferId);
  if (!t || t.state !== "paused") return null;
  t.state = "active";
  this._send({ v: 1, type: "file.resume", roomId: this.roomId, transferId: t.transferId });
  this._renderTransfers();
  return Object.assign({}, t);
};

RemoteFileManagerUI.prototype.cancelTransfer = function (transferId) {
  var t = this._findTransfer(transferId);
  if (!t || t.state === "canceled" || t.state === "done") return null;
  t.state = "canceled";
  t.speedBps = 0;
  this._send({ v: 1, type: "file.cancel", roomId: this.roomId, transferId: t.transferId });
  this._renderTransfers();
  return Object.assign({}, t);
};

RemoteFileManagerUI.prototype.getTransfers = function () {
  return this.transfers.map(function (t) { return Object.assign({}, t); });
};

/* ------------------------- speed limit / conflict policy ------------------------- */

RemoteFileManagerUI.prototype.setSpeedLimit = function (value) {
  var bps = resolveSpeedInput(value);
  if (bps == null) return this.speedLimitBps; // invalid input ignored
  this.speedLimitBps = bps;
  if (this.speedSelectEl) this.speedSelectEl.value = String(bps);
  this._emitConfig();
  return this.speedLimitBps;
};

RemoteFileManagerUI.prototype.setConflictPolicy = function (policy) {
  var key = String(policy == null ? "" : policy);
  if (CONFLICT_POLICIES.indexOf(key) < 0) return this.conflictPolicy; // invalid ignored
  this.conflictPolicy = key;
  if (this.conflictSelectEl) this.conflictSelectEl.value = key;
  this._emitConfig();
  return this.conflictPolicy;
};

/* ------------------------- inbound messages ------------------------- */

RemoteFileManagerUI.prototype.handleMessage = function (msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.type === "fs.list.res") {
    var paneId = null;
    if (msg.pane === "local" || msg.pane === "remote") paneId = msg.pane;
    else if (msg.path != null) {
      var want = normalizePath(String(msg.path));
      if (this.panes.local.path === want) paneId = "local";
      else if (this.panes.remote.path === want) paneId = "remote";
      else paneId = "remote";
    } else {
      paneId = "remote";
    }
    return this.setEntries(paneId, msg.path, msg.entries);
  }
  if (msg.type === "fs.op.res") {
    if (msg.ok === true) this._requestList(this.activePane);
    return true;
  }
  return false;
};

/* ------------------------- state / lifecycle ------------------------- */

function paneState(pane) {
  return {
    path: pane.path,
    entries: pane.entries.map(function (e) { return Object.assign({}, e); }),
    selectedPath: pane.selectedPath,
    sort: { key: pane.sortKey, dir: pane.sortDir },
  };
}

RemoteFileManagerUI.prototype.getState = function () {
  return {
    activePane: this.activePane,
    roomId: this.roomId,
    speedLimitBps: this.speedLimitBps,
    conflictPolicy: this.conflictPolicy,
    parallelStreams: this.parallelStreams,
    local: paneState(this.panes.local),
    remote: paneState(this.panes.remote),
    transfers: this.getTransfers(),
  };
};

RemoteFileManagerUI.prototype.destroy = function () {
  if (this.rootEl) {
    off(this.rootEl, "click", this._onClick);
    off(this.rootEl, "change", this._onChange);
  }
  this._onClick = null;
  this._onChange = null;
  if (this.containerEl) clear(this.containerEl);
  this.rootEl = null;
  this._paneEls = {};
};

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

var api = {
  RemoteFileManagerUI: RemoteFileManagerUI,
  SPEED_LIMITS: SPEED_LIMITS,
  CONFLICT_POLICIES: CONFLICT_POLICIES,
  formatSize: formatSize,
  formatSpeed: formatSpeed,
  formatMtime: formatMtime,
  normalizePath: normalizePath,
  parentPath: parentPath,
  joinPath: joinPath,
};

  return api;
});
