/* YoYoRemote controller — v8 Multi-Tab / Split-Pane Terminal Mux.
 *
 * Zero bundler, UMD-style (v7 house pattern): classic <script> safe
 * (window.YoYoTerminalMuxV8), CJS module.exports, ES-module import safe:
 *   - TerminalMuxUI  tmux-style multi-window tab bar (+ New Window, rename,
 *                    close), split-pane H/V container (Split H, Split V,
 *                    close pane, active-pane highlight), scrollback search
 *                    bar (copy-mode match highlight), read-only spectator
 *                    badge, saved command snippets dropdown with one-click
 *                    execute, emitting pty.window.* / pty.pane.* /
 *                    pty.capture / pty.data messages.
 *   - DEFAULT_SNIPPETS helper export.
 *
 * Emitted messages follow packages/protocol/src/v8-types.ts (v:1):
 *   pty.window.new {roomId,windowId,shell?,cols,rows,cwd?}
 *   pty.window.close {roomId,windowId}
 *   pty.pane.split {roomId,windowId,paneId,direction,ratio}
 *   pty.pane.close {roomId,windowId,paneId}
 *   pty.pane.focus {roomId,windowId,paneId}
 *   pty.layout.sync {roomId,windows:[{windowId,focusedPaneId,panes:[...]}]}
 *   pty.capture {roomId,windowId,paneId,format,includeScrollback}
 *   pty.data {roomId,ptyId/,windowId,paneId,data}   (ptyId falls back to paneId)
 *   pty.window.rename {roomId,windowId,name}        (UI-local until agent acks)
 * `direction` uses the v8 protocol values "horizontal" | "vertical": in tmux
 * terms Split H splits side-by-side ("horizontal" direction below = panes
 * laid out left/right), Split V stacks top/bottom.
 *
 * Every mount point is optional: a missing containerEl degrades to a silent
 * state-only component. Rendering is strictly textContent-based (XSS safe).
 * The terminal body is a plain <pre> fallback surface: hosts may swap in
 * xterm.js later via renderPaneBody() without changing this state model.
 */
(function (root, factory) {
  "use strict";
  var api = null;
  if (typeof module === "object" && module.exports) {
    api = factory();
    module.exports = api;
  }
  if (!api) api = factory();
  if (root) root.YoYoTerminalMuxV8 = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

var DEFAULT_SNIPPETS = [
  { name: "List files", body: "ls -la" },
  { name: "System info", body: "uname -a && df -h" },
  { name: "Disk free", body: "df -h" },
  { name: "Top processes", body: "top" },
];

var SEARCH_MAX_MATCHES = 200;
var SCROLLBACK_LINE_CAP = 2000;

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

function clampColsRows(value, fallback) {
  var n = Math.round(Number(value));
  if (!Number.isFinite(n)) n = fallback;
  if (n < 1) n = 1;
  if (n > 1000) n = 1000;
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

function normalizeSplitDir(dir) {
  var d = String(dir == null ? "" : dir).toLowerCase();
  if (d === "h" || d === "horizontal" || d === "side") return "horizontal";
  if (d === "v" || d === "vertical" || d === "stack") return "vertical";
  return null;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/* ------------------------------------------------------------------ */
/* TerminalMuxUI                                                       */
/* ------------------------------------------------------------------ */

function TerminalMuxUI(opts) {
  var o = opts || {};
  this.doc = docOf(o);
  this.containerEl = o.containerEl || null;
  this.roomId = o.roomId != null && String(o.roomId) !== "" ? String(o.roomId) : "room-1";
  this.hooks = o.hooks || {};
  this.sendHook = resolveSend(o);
  this.readOnly = o.readOnly === true || o.readonly === true;
  this.shell = o.shell != null && String(o.shell) !== "" ? String(o.shell) : undefined;
  this.cwd = o.cwd != null && String(o.cwd) !== "" ? String(o.cwd) : undefined;

  this.windows = []; // [{windowId,name,panes:[{paneId,cols,rows,scrollback}],focusedPaneId,layoutDirection}]
  this.activeWindowId = null;
  this._windowSeq = 0;
  this._paneSeq = 0;
  this.searchQuery = "";
  this.searchMatches = [];
  this.searchIndex = 0;
  this.snippets = normalizeSnippets(o.snippets);

  this.rootEl = null;
  this._onClick = null;
  this._onChange = null;
  this._onInput = null;

  this._build();

  /* Seed one window/pane so the mux renders a usable terminal immediately. */
  if (this.windows.length === 0) {
    if (Array.isArray(o.windows) && o.windows.length > 0) {
      for (var i = 0; i < o.windows.length; i++) this._adoptWindow(o.windows[i]);
      this.activeWindowId = this.windows[0].windowId;
      this._render();
    } else {
      this.createWindow();
    }
  }
}

function normalizeSnippets(list) {
  var out = [];
  var src = Array.isArray(list) ? list : DEFAULT_SNIPPETS;
  for (var i = 0; i < src.length; i++) {
    var s = src[i];
    if (!s || typeof s !== "object") continue;
    var name = s.name != null ? String(s.name) : "";
    var body = s.body != null ? String(s.body) : (s.command != null ? String(s.command) : "");
    if (name === "" || body === "") continue;
    out.push({ name: name, body: body });
  }
  return out;
}

TerminalMuxUI.prototype._send = function (msg) {
  if (typeof this.sendHook === "function") this.sendHook(msg);
};

TerminalMuxUI.prototype._newWindowId = function () {
  this._windowSeq += 1;
  return "w" + this._windowSeq;
};

TerminalMuxUI.prototype._newPaneId = function () {
  this._paneSeq += 1;
  return "p" + this._paneSeq;
};

TerminalMuxUI.prototype._findWindow = function (windowId) {
  if (windowId == null) return null;
  var id = String(windowId);
  for (var i = 0; i < this.windows.length; i++) {
    if (this.windows[i].windowId === id) return this.windows[i];
  }
  return null;
};

TerminalMuxUI.prototype._activeWindow = function () {
  return this._findWindow(this.activeWindowId) || this.windows[0] || null;
};

function findPane(win, paneId) {
  if (!win || paneId == null) return null;
  var id = String(paneId);
  for (var i = 0; i < win.panes.length; i++) {
    if (win.panes[i].paneId === id) return win.panes[i];
  }
  return null;
}

function makePane(paneId, source) {
  var o = source && typeof source === "object" ? source : {};
  var lines = Array.isArray(o.scrollback) ? o.scrollback.map(function (l) { return String(l); }) : [];
  if (lines.length > SCROLLBACK_LINE_CAP) lines = lines.slice(lines.length - SCROLLBACK_LINE_CAP);
  return {
    paneId: paneId,
    cols: clampColsRows(o.cols, 80),
    rows: clampColsRows(o.rows, 24),
    scrollback: lines,
  };
}

TerminalMuxUI.prototype._adoptWindow = function (spec) {
  var s = spec && typeof spec === "object" ? spec : {};
  var windowId = s.windowId != null && String(s.windowId) !== "" ? String(s.windowId) : this._newWindowId();
  if (this._findWindow(windowId)) windowId = this._newWindowId();
  var paneSpecs = Array.isArray(s.panes) && s.panes.length > 0 ? s.panes : [{}];
  var panes = [];
  for (var i = 0; i < paneSpecs.length; i++) {
    var ps = paneSpecs[i] && typeof paneSpecs[i] === "object" ? paneSpecs[i] : {};
    var pid = ps.paneId != null && String(ps.paneId) !== "" ? String(ps.paneId) : this._newPaneId();
    panes.push(makePane(pid, ps));
  }
  var focused = s.focusedPaneId != null && findPane({ panes: panes }, s.focusedPaneId)
    ? String(s.focusedPaneId)
    : panes[0].paneId;
  var win = {
    windowId: windowId,
    name: s.name != null && String(s.name) !== "" ? String(s.name) : windowId,
    panes: panes,
    focusedPaneId: focused,
    layoutDirection: s.layoutDirection === "vertical" ? "vertical" : "horizontal",
  };
  this.windows.push(win);
  return win;
};

/* ------------------------- construction ------------------------- */

TerminalMuxUI.prototype._build = function () {
  var doc = this.doc;
  if (!doc || !this.containerEl) return;

  clear(this.containerEl);

  var root = elOf(doc, "div", "mux-root");
  if (!root) return;
  setAttr(root, "data-terminal-mux", "1");
  this.rootEl = root;

  /* Tab bar: window tabs + rename/close per tab + "+ New Window". */
  var tabbar = elOf(doc, "div", "mux-tabbar");
  setAttr(tabbar, "data-tab-bar", "1");
  this.tabBarEl = tabbar;
  root.appendChild(tabbar);

  /* Toolbar: Split H / Split V / capture / search / snippets / badge. */
  var toolbar = elOf(doc, "div", "mux-toolbar");

  var splitH = elOf(doc, "button", "mux-btn", "Split H");
  splitH.type = "button";
  setAttr(splitH, "data-action", "split-h");
  var splitV = elOf(doc, "button", "mux-btn", "Split V");
  splitV.type = "button";
  setAttr(splitV, "data-action", "split-v");
  var captureBtn = elOf(doc, "button", "mux-btn", "Capture");
  captureBtn.type = "button";
  setAttr(captureBtn, "data-action", "capture");
  toolbar.appendChild(splitH);
  toolbar.appendChild(splitV);
  toolbar.appendChild(captureBtn);

  var searchInput = elOf(doc, "input", "mux-search-input");
  setAttr(searchInput, "data-search-input", "1");
  searchInput.type = "search";
  setAttr(searchInput, "placeholder", "Search scrollback");
  this.searchInputEl = searchInput;
  toolbar.appendChild(searchInput);

  var searchCount = elOf(doc, "span", "mux-search-count", "");
  setAttr(searchCount, "data-search-count", "1");
  this.searchCountEl = searchCount;
  toolbar.appendChild(searchCount);

  var snippetSel = elOf(doc, "select", "mux-snippet-select");
  setAttr(snippetSel, "data-snippet-select", "1");
  var placeholder = elOf(doc, "option", null, "Run snippet\u2026");
  placeholder.value = "";
  snippetSel.appendChild(placeholder);
  for (var i = 0; i < this.snippets.length; i++) {
    var so = elOf(doc, "option", null, this.snippets[i].name);
    so.value = String(i);
    snippetSel.appendChild(so);
  }
  this.snippetSelectEl = snippetSel;
  toolbar.appendChild(snippetSel);

  var snippetBtn = elOf(doc, "button", "mux-btn", "Run");
  snippetBtn.type = "button";
  setAttr(snippetBtn, "data-action", "run-snippet");
  toolbar.appendChild(snippetBtn);

  var badge = elOf(doc, "span", "mux-readonly-badge", "Read-only spectator");
  setAttr(badge, "data-readonly-badge", "1");
  badge.hidden = !this.readOnly;
  if (!this.readOnly) setAttr(badge, "hidden", "");
  this.badgeEl = badge;
  toolbar.appendChild(badge);

  root.appendChild(toolbar);

  /* Split-pane container. */
  var panesEl = elOf(doc, "div", "mux-panes");
  setAttr(panesEl, "data-pane-container", "1");
  this.panesEl = panesEl;
  root.appendChild(panesEl);

  this.containerEl.appendChild(root);

  var self = this;
  this._onClick = function (ev) { self._handleClick(ev); };
  this._onChange = function (ev) { self._handleChange(ev); };
  this._onInput = function (ev) { self._handleInput(ev); };
  on(root, "click", this._onClick);
  on(root, "change", this._onChange);
  on(root, "input", this._onInput);
};

/* ------------------------- rendering ------------------------- */

TerminalMuxUI.prototype._render = function () {
  this._renderTabs();
  this._renderPanes();
  this._renderSearchCount();
  if (this.searchInputEl && this.searchInputEl.value !== this.searchQuery) {
    this.searchInputEl.value = this.searchQuery;
  }
  if (this.badgeEl) {
    this.badgeEl.hidden = !this.readOnly;
    if (this.readOnly) {
      if (typeof this.badgeEl.removeAttribute === "function") this.badgeEl.removeAttribute("hidden");
    } else {
      setAttr(this.badgeEl, "hidden", "");
    }
  }
  setAttr(this.containerEl, "data-readonly", this.readOnly ? "1" : "0");
};

TerminalMuxUI.prototype._renderTabs = function () {
  if (!this.tabBarEl) return;
  var doc = this.doc;
  clear(this.tabBarEl);

  for (var i = 0; i < this.windows.length; i++) {
    var win = this.windows[i];
    var isActive = win.windowId === this.activeWindowId;

    var tab = elOf(doc, "div", "mux-tab");
    setAttr(tab, "data-tab", win.windowId);
    setAttr(tab, "data-active", isActive ? "1" : "0");
    if (tab.classList) tab.classList.toggle("active", isActive);

    var label = elOf(doc, "span", "mux-tab-label", win.name); // textContent — XSS safe
    setAttr(label, "data-tab-label", win.windowId);
    tab.appendChild(label);

    var renameBtn = elOf(doc, "button", "mux-tab-rename", "Rename");
    renameBtn.type = "button";
    setAttr(renameBtn, "data-action", "rename-window");
    setAttr(renameBtn, "data-window-id", win.windowId);
    tab.appendChild(renameBtn);

    var closeBtn = elOf(doc, "button", "mux-tab-close", "\u00D7");
    closeBtn.type = "button";
    setAttr(closeBtn, "data-action", "close-window");
    setAttr(closeBtn, "data-window-id", win.windowId);
    tab.appendChild(closeBtn);

    this.tabBarEl.appendChild(tab);
  }

  var newBtn = elOf(doc, "button", "mux-tab-new", "+ New Window");
  newBtn.type = "button";
  setAttr(newBtn, "data-action", "new-window");
  this.tabBarEl.appendChild(newBtn);
};

/* Render one scrollback line with search matches wrapped in <mark>. */
TerminalMuxUI.prototype._renderLineWithSearch = function (lineEl, text, query) {
  var doc = this.doc;
  if (!query) {
    lineEl.textContent = text; // textContent — XSS safe
    return;
  }
  var lowerText = text.toLowerCase();
  var lowerQuery = query.toLowerCase();
  var idx = lowerText.indexOf(lowerQuery);
  if (idx < 0) {
    lineEl.textContent = text;
    return;
  }
  var pos = 0;
  while (idx >= 0) {
    if (idx > pos) {
      var before = doc.createElement("span");
      before.textContent = text.slice(pos, idx);
      lineEl.appendChild(before);
    }
    var mark = doc.createElement("mark");
    mark.className = "mux-search-hit";
    mark.textContent = text.slice(idx, idx + query.length);
    lineEl.appendChild(mark);
    pos = idx + query.length;
    idx = pos >= text.length ? -1 : lowerText.indexOf(lowerQuery, pos);
  }
  if (pos < text.length) {
    var tail = doc.createElement("span");
    tail.textContent = text.slice(pos);
    lineEl.appendChild(tail);
  }
};

TerminalMuxUI.prototype._renderPanes = function () {
  if (!this.panesEl) return;
  var doc = this.doc;
  clear(this.panesEl);

  var win = this._activeWindow();
  if (!win) {
    var empty = elOf(doc, "div", "mux-empty", "No windows");
    if (empty) this.panesEl.appendChild(empty);
    return;
  }

  setAttr(this.panesEl, "data-active-window", win.windowId);
  setAttr(this.panesEl, "data-layout", win.layoutDirection);
  if (this.panesEl.style) {
    this.panesEl.style.flexDirection = win.layoutDirection === "vertical" ? "column" : "row";
  }

  for (var i = 0; i < win.panes.length; i++) {
    var pane = win.panes[i];
    var isFocused = pane.paneId === win.focusedPaneId;

    var paneEl = elOf(doc, "section", "mux-pane");
    setAttr(paneEl, "data-pane", pane.paneId);
    setAttr(paneEl, "data-window-id", win.windowId);
    setAttr(paneEl, "data-active", isFocused ? "1" : "0");
    if (paneEl.classList) paneEl.classList.toggle("active", isFocused);

    var head = elOf(doc, "div", "mux-pane-head");
    var title = elOf(doc, "span", "mux-pane-title", pane.paneId + "  " + pane.cols + "\u00D7" + pane.rows);
    setAttr(title, "data-pane-title", pane.paneId);
    head.appendChild(title);

    var closeBtn = elOf(doc, "button", "mux-pane-close", "Close pane");
    closeBtn.type = "button";
    setAttr(closeBtn, "data-action", "close-pane");
    setAttr(closeBtn, "data-window-id", win.windowId);
    setAttr(closeBtn, "data-pane-id", pane.paneId);
    head.appendChild(closeBtn);
    paneEl.appendChild(head);

    var body = elOf(doc, "pre", "mux-pane-body");
    if (body) {
      setAttr(body, "data-pane-body", pane.paneId);
      setAttr(body, "data-readonly", this.readOnly ? "1" : "0");
      if (pane.scrollback.length === 0) {
        body.textContent = "";
      } else {
        for (var li = 0; li < pane.scrollback.length; li++) {
          var lineEl = elOf(doc, "div", "mux-line");
          if (!lineEl) continue;
          this._renderLineWithSearch(lineEl, pane.scrollback[li], this.searchQuery);
          body.appendChild(lineEl);
        }
      }
      paneEl.appendChild(body);
    }

    this.panesEl.appendChild(paneEl);
  }
};

TerminalMuxUI.prototype._renderSearchCount = function () {
  if (!this.searchCountEl) return;
  if (!this.searchQuery) {
    this.searchCountEl.textContent = "";
    return;
  }
  var total = this.searchMatches.length;
  this.searchCountEl.textContent =
    total === 0 ? "0 matches" : String(this.searchIndex + 1) + "/" + total;
};

/* ------------------------- interaction ------------------------- */

TerminalMuxUI.prototype._handleClick = function (ev) {
  if (!ev || !ev.target || !this.rootEl) return;
  var target = ev.target;
  var root = this.rootEl;

  var actionEl = closestUp(target, function (n) { return n.getAttribute("data-action") != null; }, root);
  if (actionEl) {
    var act = actionEl.getAttribute("data-action");
    var wid = actionEl.getAttribute("data-window-id");
    if (act === "new-window") { this.createWindow(); return; }
    if (act === "close-window" && wid) { this.closeWindow(wid); return; }
    if (act === "rename-window" && wid) { this.renameWindow(wid); return; }
    if (act === "split-h") { this.splitPane("horizontal"); return; }
    if (act === "split-v") { this.splitPane("vertical"); return; }
    if (act === "close-pane") { this.closePane(wid, actionEl.getAttribute("data-pane-id")); return; }
    if (act === "capture") {
      var win = this._activeWindow();
      if (win) this.capture(win.windowId, win.focusedPaneId);
      return;
    }
    if (act === "run-snippet") { this.runSelectedSnippet(); return; }
  }

  /* Tab click (label area) selects that window. */
  var tab = closestUp(target, function (n) { return n.getAttribute("data-tab") != null; }, root);
  if (tab) {
    this.selectWindow(tab.getAttribute("data-tab"));
    return;
  }

  /* Pane click focuses that pane. */
  var paneEl = closestUp(target, function (n) { return n.getAttribute("data-pane") != null; }, root);
  if (paneEl) {
    this.focusPane(paneEl.getAttribute("data-window-id"), paneEl.getAttribute("data-pane"));
  }
};

TerminalMuxUI.prototype._handleChange = function (ev) {
  if (!ev || !ev.target || !this.rootEl) return;
  var target = ev.target;
  if (target.getAttribute && target.getAttribute("data-snippet-select") != null) {
    if (target.value === "") return;
    this.runSnippetByIndex(Number(target.value));
  }
};

TerminalMuxUI.prototype._handleInput = function (ev) {
  if (!ev || !ev.target || !this.rootEl) return;
  var target = ev.target;
  if (target.getAttribute && target.getAttribute("data-search-input") != null) {
    this.setSearchQuery(target.value);
  }
};

/* ------------------------- window API ------------------------- */

TerminalMuxUI.prototype.createWindow = function (name) {
  var windowId = this._newWindowId();
  var paneId = this._newPaneId();
  var first = clampColsRows(this._firstPaneCols(), 80);
  var win = {
    windowId: windowId,
    name: name != null && String(name).trim() !== "" ? String(name).trim() : "window " + windowId,
    panes: [makePane(paneId, { cols: first, rows: 24 })],
    focusedPaneId: paneId,
    layoutDirection: "horizontal",
  };
  this.windows.push(win);
  this.activeWindowId = windowId;

  var msg = {
    v: 1,
    type: "pty.window.new",
    roomId: this.roomId,
    windowId: windowId,
    cols: win.panes[0].cols,
    rows: win.panes[0].rows,
  };
  if (this.shell) msg.shell = this.shell;
  if (this.cwd) msg.cwd = this.cwd;
  this._send(msg);

  this._render();
  if (typeof this.hooks.onWindowCreate === "function") this.hooks.onWindowCreate(windowId);
  return windowId;
};

TerminalMuxUI.prototype._firstPaneCols = function () {
  var win = this._activeWindow();
  return win && win.panes[0] ? win.panes[0].cols : 80;
};

TerminalMuxUI.prototype.closeWindow = function (windowId) {
  var win = this._findWindow(windowId);
  if (!win) return false;
  this.windows.splice(this.windows.indexOf(win), 1);
  if (this.activeWindowId === win.windowId) {
    this.activeWindowId = this.windows.length ? this.windows[0].windowId : null;
  }
  this._send({ v: 1, type: "pty.window.close", roomId: this.roomId, windowId: win.windowId });
  this._recomputeSearch();
  this._render();
  return true;
};

TerminalMuxUI.prototype.selectWindow = function (windowId) {
  var win = this._findWindow(windowId);
  if (!win) return false;
  this.activeWindowId = win.windowId;
  this._recomputeSearch();
  this._render();
  return true;
};

TerminalMuxUI.prototype.renameWindow = function (windowId, name) {
  var win = this._findWindow(windowId);
  if (!win) return null;
  var nextName = name != null && String(name).trim() !== "" ? String(name).trim() : "window " + win.windowId;
  win.name = nextName;
  this._send({
    v: 1,
    type: "pty.window.rename",
    roomId: this.roomId,
    windowId: win.windowId,
    name: nextName,
  });
  this._renderTabs();
  return nextName;
};

/* ------------------------- pane API ------------------------- */

TerminalMuxUI.prototype.splitPane = function (direction, opts) {
  var dir = normalizeSplitDir(direction);
  if (!dir) return null;
  var win = this._activeWindow();
  if (!win) return null;
  var o = opts && typeof opts === "object" ? opts : {};
  var source = findPane(win, o.sourcePaneId != null ? o.sourcePaneId : win.focusedPaneId) || win.panes[0];
  if (!source) return null;

  var paneId = this._newPaneId();
  var halfCols = Math.max(1, Math.floor(source.cols / 2));
  var halfRows = Math.max(1, Math.floor(source.rows / 2));
  var pane = makePane(paneId, {
    cols: dir === "horizontal" ? halfCols : source.cols,
    rows: dir === "vertical" ? halfRows : source.rows,
  });

  var idx = win.panes.indexOf(source);
  win.panes.splice(idx + 1, 0, pane);
  if (dir === "horizontal") source.cols = Math.max(1, source.cols - halfCols);
  else source.rows = Math.max(1, source.rows - halfRows);
  win.focusedPaneId = paneId;
  win.layoutDirection = dir;

  var ratio = 0.5;
  if (typeof o.ratio === "number" && Number.isFinite(o.ratio) && o.ratio >= 0.05 && o.ratio <= 0.95) {
    ratio = o.ratio;
  }
  this._send({
    v: 1,
    type: "pty.pane.split",
    roomId: this.roomId,
    windowId: win.windowId,
    paneId: paneId,
    direction: dir,
    ratio: ratio,
  });
  this._sendLayout(win);

  this._render();
  return paneId;
};

TerminalMuxUI.prototype.closePane = function (windowId, paneId) {
  var win = this._findWindow(windowId);
  if (!win) return false;
  var pane = findPane(win, paneId) || findPane(win, win.focusedPaneId);
  if (!pane || win.panes.length <= 1) return false; // last pane closes with its window
  win.panes.splice(win.panes.indexOf(pane), 1);
  if (win.focusedPaneId === pane.paneId) win.focusedPaneId = win.panes[0].paneId;
  this._send({
    v: 1,
    type: "pty.pane.close",
    roomId: this.roomId,
    windowId: win.windowId,
    paneId: pane.paneId,
  });
  this._sendLayout(win);
  this._recomputeSearch();
  this._render();
  return true;
};

TerminalMuxUI.prototype.focusPane = function (windowId, paneId) {
  var win = this._findWindow(windowId);
  if (!win) return false;
  var pane = findPane(win, paneId);
  if (!pane) return false;
  win.focusedPaneId = pane.paneId;
  if (win.windowId !== this.activeWindowId) this.activeWindowId = win.windowId;
  this._send({
    v: 1,
    type: "pty.pane.focus",
    roomId: this.roomId,
    windowId: win.windowId,
    paneId: pane.paneId,
  });
  this._render();
  return true;
};

TerminalMuxUI.prototype._sendLayout = function (win) {
  if (!win) return;
  this._send({
    v: 1,
    type: "pty.layout.sync",
    roomId: this.roomId,
    windows: [
      {
        windowId: win.windowId,
        focusedPaneId: win.focusedPaneId,
        panes: win.panes.map(function (p) {
          return { paneId: p.paneId, cols: p.cols, rows: p.rows };
        }),
      },
    ],
  });
};

/* ------------------------- capture / input ------------------------- */

TerminalMuxUI.prototype.capture = function (windowId, paneId, opts) {
  var win = this._findWindow(windowId) || this._activeWindow();
  if (!win) return null;
  var pane = findPane(win, paneId) || findPane(win, win.focusedPaneId) || win.panes[0];
  if (!pane) return null;
  var o = opts && typeof opts === "object" ? opts : {};
  var msg = {
    v: 1,
    type: "pty.capture",
    roomId: this.roomId,
    windowId: win.windowId,
    paneId: pane.paneId,
    format: o.format === "ansi" ? "ansi" : "text",
    includeScrollback: o.includeScrollback !== false,
  };
  this._send(msg);
  return msg;
};

TerminalMuxUI.prototype.setReadOnly = function (on) {
  this.readOnly = !!on;
  this._render();
  return this.readOnly;
};

TerminalMuxUI.prototype.sendInput = function (text) {
  if (this.readOnly) return false; // spectator badge: input is suppressed
  if (typeof text !== "string" || text === "") return false;
  var win = this._activeWindow();
  if (!win) return false;
  var pane = findPane(win, win.focusedPaneId) || win.panes[0];
  if (!pane) return false;
  this._send({
    v: 1,
    type: "pty.data",
    roomId: this.roomId,
    ptyId: pane.paneId,
    windowId: win.windowId,
    paneId: pane.paneId,
    data: text,
  });
  this.appendOutput(win.windowId, pane.paneId, text);
  return true;
};

/* ------------------------- scrollback + search ------------------------- */

TerminalMuxUI.prototype.appendOutput = function (windowId, paneId, text) {
  var win = this._findWindow(windowId) || this._activeWindow();
  if (!win) return false;
  var pane = findPane(win, paneId) || findPane(win, win.focusedPaneId) || win.panes[0];
  if (!pane) return false;
  var chunk = String(text == null ? "" : text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (chunk === "") return true;
  var lines = chunk.split("\n");
  // A trailing newline yields a final "" segment that starts the next line;
  // keep it so consecutive appends join correctly.
  var hasTrailingNewline = chunk.charAt(chunk.length - 1) === "\n";
  if (hasTrailingNewline) lines.pop();
  var startIdx = pane.scrollback.length - 1;
  if (startIdx < 0) {
    pane.scrollback.push("");
    startIdx = 0;
  }
  pane.scrollback[startIdx] += lines[0];
  for (var i = 1; i < lines.length; i++) pane.scrollback.push(lines[i]);
  if (!hasTrailingNewline && lines.length > 1) {
    // last segment already pushed as its own line — fine as-is
  }
  while (pane.scrollback.length > SCROLLBACK_LINE_CAP) pane.scrollback.shift();
  this._recomputeSearch();
  if (win.windowId === this.activeWindowId) this._renderPanes();
  return true;
};

TerminalMuxUI.prototype._recomputeSearch = function () {
  this.searchMatches = [];
  this.searchIndex = 0;
  if (!this.searchQuery) return;
  var win = this._activeWindow();
  if (!win) return;
  var needle = this.searchQuery.toLowerCase();
  for (var pi = 0; pi < win.panes.length; pi++) {
    var pane = win.panes[pi];
    for (var li = 0; li < pane.scrollback.length; li++) {
      var hay = pane.scrollback[li].toLowerCase();
      var pos = hay.indexOf(needle);
      while (pos >= 0) {
        this.searchMatches.push({ paneId: pane.paneId, line: li, index: pos });
        if (this.searchMatches.length >= SEARCH_MAX_MATCHES) {
          this._renderSearchCount();
          return;
        }
        pos = hay.indexOf(needle, pos + Math.max(1, this.searchQuery.length));
      }
    }
  }
};

TerminalMuxUI.prototype.setSearchQuery = function (query) {
  this.searchQuery = String(query == null ? "" : query);
  this._recomputeSearch();
  if (this.searchInputEl && this.searchInputEl.value !== this.searchQuery) {
    this.searchInputEl.value = this.searchQuery;
  }
  this._renderPanes();
  this._renderSearchCount();
  return this.searchMatches.length;
};

TerminalMuxUI.prototype.nextMatch = function () {
  if (this.searchMatches.length === 0) return -1;
  this.searchIndex = (this.searchIndex + 1) % this.searchMatches.length;
  this._renderSearchCount();
  return this.searchIndex;
};

TerminalMuxUI.prototype.prevMatch = function () {
  if (this.searchMatches.length === 0) return -1;
  this.searchIndex = (this.searchIndex - 1 + this.searchMatches.length) % this.searchMatches.length;
  this._renderSearchCount();
  return this.searchIndex;
};

/* ------------------------- snippets ------------------------- */

TerminalMuxUI.prototype.getSnippets = function () {
  return this.snippets.map(function (s) { return { name: s.name, body: s.body }; });
};

TerminalMuxUI.prototype.runSnippet = function (snippet) {
  if (this.readOnly) return false;
  if (!snippet || typeof snippet !== "object") return false;
  var body = snippet.body != null ? String(snippet.body) : "";
  if (body === "") return false;
  return this.sendInput(body + "\n");
};

TerminalMuxUI.prototype.runSnippetByIndex = function (index) {
  var i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= this.snippets.length) return false;
  var ok = this.runSnippet(this.snippets[i]);
  if (this.snippetSelectEl) this.snippetSelectEl.value = "";
  return ok;
};

TerminalMuxUI.prototype.runSelectedSnippet = function () {
  if (!this.snippetSelectEl) return false;
  return this.runSnippetByIndex(Number(this.snippetSelectEl.value));
};

/* ------------------------- inbound messages ------------------------- */

TerminalMuxUI.prototype.handleMessage = function (msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.type === "pty.layout.sync" && Array.isArray(msg.windows)) {
    var rebuilt = [];
    for (var i = 0; i < msg.windows.length; i++) {
      var w = msg.windows[i];
      if (!w || typeof w !== "object" || w.windowId == null) continue;
      var existing = this._findWindow(w.windowId);
      var paneSpecs = Array.isArray(w.panes) ? w.panes : [];
      var panes = [];
      for (var j = 0; j < paneSpecs.length; j++) {
        var ps = paneSpecs[j];
        if (!ps || ps.paneId == null) continue;
        var prev = existing ? findPane(existing, ps.paneId) : null;
        var pane = prev || makePane(String(ps.paneId), ps);
        pane.cols = clampColsRows(ps.cols, pane.cols);
        pane.rows = clampColsRows(ps.rows, pane.rows);
        panes.push(pane);
      }
      if (panes.length === 0) continue;
      rebuilt.push({
        windowId: String(w.windowId),
        name: existing ? existing.name : String(w.windowId),
        panes: panes,
        focusedPaneId:
          w.focusedPaneId != null && findPane({ panes: panes }, w.focusedPaneId)
            ? String(w.focusedPaneId)
            : panes[0].paneId,
        layoutDirection: existing ? existing.layoutDirection : "horizontal",
      });
    }
    if (rebuilt.length > 0) {
      this.windows = rebuilt;
      if (!this._findWindow(this.activeWindowId)) this.activeWindowId = rebuilt[0].windowId;
      this._recomputeSearch();
      this._render();
      return true;
    }
    return false;
  }
  if (msg.type === "pty.data" || msg.type === "pty.output") {
    var data = msg.data != null ? String(msg.data) : "";
    if (msg.windowId != null || msg.paneId != null) {
      return this.appendOutput(msg.windowId, msg.paneId, data);
    }
    return this.appendOutput(null, null, data);
  }
  return false;
};

/* ------------------------- state / lifecycle ------------------------- */

function paneState(pane) {
  return {
    paneId: pane.paneId,
    cols: pane.cols,
    rows: pane.rows,
    scrollback: pane.scrollback.slice(),
  };
}

TerminalMuxUI.prototype.getState = function () {
  var active = this._activeWindow();
  return {
    roomId: this.roomId,
    readOnly: this.readOnly,
    activeWindowId: this.activeWindowId,
    windows: this.windows.map(function (w) {
      return {
        windowId: w.windowId,
        name: w.name,
        focusedPaneId: w.focusedPaneId,
        layoutDirection: w.layoutDirection,
        panes: w.panes.map(paneState),
      };
    }),
    activePaneId: active ? active.focusedPaneId : null,
    search: {
      query: this.searchQuery,
      matchCount: this.searchMatches.length,
      index: this.searchIndex,
    },
    snippets: this.getSnippets(),
  };
};

TerminalMuxUI.prototype.destroy = function () {
  if (this.rootEl) {
    off(this.rootEl, "click", this._onClick);
    off(this.rootEl, "change", this._onChange);
    off(this.rootEl, "input", this._onInput);
  }
  this._onClick = null;
  this._onChange = null;
  this._onInput = null;
  if (this.containerEl) clear(this.containerEl);
  this.rootEl = null;
  this.tabBarEl = null;
  this.panesEl = null;
};

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

var api = {
  TerminalMuxUI: TerminalMuxUI,
  DEFAULT_SNIPPETS: DEFAULT_SNIPPETS,
};

  return api;
});
