/* YoYoRemote controller — v8 Multi-Device Fleet Wall + Seamless RemoteApp Dock
 *
 * Zero-build ES module (no bundler). Exposes:
 *   - FleetWallUI       multi-device thumbnail wall: 2x2 / 3x3 / auto grid,
 *                       live online/FPS/RTT badges, click-to-promote focus,
 *                       Broadcast Mode (checkbox selection -> fleet.broadcast.input),
 *                       Batch Job runner (fleet.job.dispatch + per-device status).
 *   - RemoteAppDockUI   Seamless RemoteApp Dock: pinned apps, catalog search,
 *                       one-click launch / focus (app.launch / app.action).
 *   - window.YoYoFleetWallV8
 *
 * Wire shapes mirror packages/protocol/src/v8-types.ts exactly:
 *   { v:1, type:"fleet.broadcast.input", fleetId, deviceIds[], input:{kind,data?} }
 *   { v:1, type:"fleet.job.dispatch", fleetId, jobId, deviceId, jobType, payload? }
 *   { v:1, type:"fleet.job.status", fleetId, jobId, deviceId, status, progressPct?, message?, timestamp }
 *   { v:1, type:"app.catalog.report", deviceId, apps: AppCatalogEntry[] }
 *   { v:1, type:"app.pin", deviceId, appId, pinned }
 *   { v:1, type:"app.launch", roomId, deviceId, appId, args? }
 *   { v:1, type:"app.action", roomId, deviceId, appId, action }
 *
 * All DOM mount points are optional: a missing containerEl degrades to a
 * silent state-only component so headless/DOM-only usage never throws.
 * Device names and app names are always rendered via textContent (never
 * innerHTML), so untrusted agent-supplied strings cannot inject markup.
 */

/* ------------------------------------------------------------------ */
/* Constants & small pure helpers                                     */
/* ------------------------------------------------------------------ */

export const FLEET_GRID_LAYOUTS = ["auto", "2x2", "3x3"];
export const FLEET_JOB_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"];
export const FLEET_JOB_TYPES = ["wol", "reboot", "launchApp", "closeApp", "applyPreferences", "updateAgent"];

export function normalizeGridLayout(layout) {
  return FLEET_GRID_LAYOUTS.includes(layout) ? layout : "auto";
}

/** Columns for a wall of `count` tiles under `layout`. auto: 1/2/3/4 ramp. */
export function gridColumnsFor(layout, count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const kind = normalizeGridLayout(layout);
  if (kind === "2x2") return 2;
  if (kind === "3x3") return 3;
  if (n <= 1) return 1;
  if (n <= 4) return 2;
  if (n <= 9) return 3;
  return 4;
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function clamp01OrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null;
}

/** Normalize one wall tile record; unknown fields are dropped, never thrown. */
export function normalizeFleetDevice(raw) {
  if (!isPlainObject(raw)) return null;
  const deviceId = String(raw.deviceId ?? raw.id ?? "").trim();
  if (!deviceId) return null;
  return {
    deviceId,
    name: String(raw.name ?? raw.hostName ?? deviceId),
    online: raw.online !== false,
    fps: Number.isFinite(Number(raw.fps)) ? Number(raw.fps) : null,
    rttMs: Number.isFinite(Number(raw.rttMs)) ? Number(raw.rttMs) : null,
    thumb: typeof raw.thumb === "string" && raw.thumb ? raw.thumb : null,
    lastSeenAt: Number.isFinite(Number(raw.lastSeenAt)) ? Number(raw.lastSeenAt) : null,
  };
}

/** Normalize one RemoteApp catalog entry (AppCatalogEntry shape). */
export function normalizeRemoteApp(raw) {
  if (!isPlainObject(raw)) return null;
  const appId = String(raw.appId ?? raw.id ?? "").trim();
  if (!appId) return null;
  return {
    appId,
    name: String(raw.name ?? appId),
    icon: typeof raw.icon === "string" ? raw.icon : undefined,
    path: typeof raw.path === "string" ? raw.path : undefined,
    pinned: raw.pinned === true,
    running: raw.running === true,
  };
}

/* ------------------------------------------------------------------ */
/* Shared DOM helpers (doc-injectable for happy-dom tests)            */
/* ------------------------------------------------------------------ */

function resolveDoc(opts) {
  if (opts && opts.doc) return opts.doc;
  if (typeof document !== "undefined") return document;
  return null;
}

function elOf(doc, tag, className, text) {
  if (!doc || typeof doc.createElement !== "function") return null;
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

function on(el, ev, fn) {
  if (el && typeof el.addEventListener === "function") el.addEventListener(ev, fn);
}

function clearChildren(el) {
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

/* ================================================================== */
/* FleetWallUI — multi-device thumbnail wall + broadcast + batch jobs */
/* ================================================================== */

export class FleetWallUI {
  /**
   * @param {object} [opts]
   * @param {Document} [opts.doc]                 injected document (defaults to global)
   * @param {Element}  [opts.containerEl]         wall mount point (optional)
   * @param {(msg:object)=>void} [opts.send]      outbound control-plane sender
   * @param {object}   [opts.hooks]               onPromote/onSelect/onBroadcast/onJobStatus/onJobDispatch/onReturnToWall/onSend
   * @param {string}   [opts.fleetId]             default "fleet-1"
   * @param {string}   [opts.layout]              "auto" | "2x2" | "3x3"
   * @param {boolean}  [opts.broadcastEnabled]    start in Broadcast Mode
   */
  constructor(opts = {}) {
    this.doc = resolveDoc(opts);
    this.containerEl = opts.containerEl || null;
    this.hooks = opts.hooks || {};
    this._sendFn = typeof opts.send === "function" ? opts.send : null;
    this.fleetId = String(opts.fleetId || "fleet-1");
    this.layout = normalizeGridLayout(opts.layout);
    this.broadcastEnabled = opts.broadcastEnabled === true;

    this.devices = new Map(); // deviceId -> normalized tile record
    this.order = []; //           insertion order of deviceIds
    this.selected = new Set(); // broadcast checkbox selection
    this.promotedId = null; //    tile promoted to focus (null = wall)
    this.jobs = new Map(); //     jobId -> {jobId, jobType, legs: Map<deviceId,{status,progressPct,message,timestamp}>}
    this._jobSeq = 0;

    this._build();
  }

  _hook(name) {
    const fn = this.hooks[name];
    return typeof fn === "function" ? fn : () => {};
  }

  /** Send a control message; never throws into UI handlers. */
  _send(msg) {
    try {
      if (this._sendFn) this._sendFn(msg);
      else this._hook("onSend")(msg);
    } catch {
      /* sender errors must not break rendering */
    }
    return msg;
  }

  /* ---------------- device tiles ---------------- */

  /** Replace the whole wall population. Returns the normalized list. */
  setDevices(list) {
    this.devices = new Map();
    this.order = [];
    const seen = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
      const dev = normalizeFleetDevice(raw);
      if (!dev || seen.has(dev.deviceId)) continue;
      seen.add(dev.deviceId);
      this.devices.set(dev.deviceId, dev);
      this.order.push(dev.deviceId);
    }
    // Prune selection / promotion for devices that left the wall.
    for (const id of [...this.selected]) if (!this.devices.has(id)) this.selected.delete(id);
    if (this.promotedId && !this.devices.has(this.promotedId)) this.promotedId = null;
    this._render();
    return this.getDevices();
  }

  /** Insert or patch one tile (e.g. a fresh fleet.thumb / presence update). */
  upsertDevice(raw) {
    const dev = normalizeFleetDevice(raw);
    if (!dev) return null;
    const prev = this.devices.get(dev.deviceId);
    const merged = prev ? { ...prev, ...dev } : dev;
    // A patch that omits fps/rtt/thumb must not blank the previous values.
    if (prev) {
      if (dev.fps == null) merged.fps = prev.fps;
      if (dev.rttMs == null) merged.rttMs = prev.rttMs;
      if (dev.thumb == null) merged.thumb = prev.thumb;
    }
    if (!prev) this.order.push(dev.deviceId);
    this.devices.set(dev.deviceId, merged);
    this._render();
    return { ...merged };
  }

  updateDevice(deviceId, patch) {
    const id = String(deviceId || "");
    if (!id || !isPlainObject(patch)) return null;
    return this.upsertDevice({ deviceId: id, ...patch });
  }

  getDevice(deviceId) {
    const dev = this.devices.get(String(deviceId || ""));
    return dev ? { ...dev } : null;
  }

  getDevices() {
    return this.order.map((id) => ({ ...this.devices.get(id) }));
  }

  /* ---------------- layout ---------------- */

  setLayout(layout) {
    this.layout = normalizeGridLayout(layout);
    if (this.layoutSelectEl) this.layoutSelectEl.value = this.layout;
    this._applyLayout();
    return this.layout;
  }

  getColumns(count = this.order.length) {
    return gridColumnsFor(this.layout, count);
  }

  _applyLayout() {
    if (!this.containerEl) return;
    const cols = this.getColumns();
    setAttr(this.containerEl, "data-layout", this.layout);
    setAttr(this.containerEl, "data-cols", cols);
    if (this.gridEl && this.gridEl.style) {
      try {
        this.gridEl.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
      } catch {
        /* style is cosmetic */
      }
    }
  }

  /* ---------------- promotion (click tile -> focus) ---------------- */

  promote(deviceId) {
    const id = String(deviceId || "");
    if (!this.devices.has(id)) return false;
    this.promotedId = id;
    if (this.gridEl) {
      const tiles = this.gridEl.querySelectorAll("[data-device-id]");
      tiles.forEach((t) => {
        const active = t.getAttribute("data-device-id") === id;
        setAttr(t, "data-promoted", active ? "true" : "false");
      });
    }
    this._hook("onPromote")(id);
    return true;
  }

  /** Esc / back-button: leave the promoted tile, keep wall subscriptions. */
  returnToWall() {
    const was = this.promotedId;
    this.promotedId = null;
    if (this.gridEl) {
      const tiles = this.gridEl.querySelectorAll("[data-device-id]");
      tiles.forEach((t) => setAttr(t, "data-promoted", "false"));
    }
    this._hook("onReturnToWall")(was);
    return was;
  }

  getPromotedId() {
    return this.promotedId;
  }

  /* ---------------- broadcast selection + input ---------------- */

  setBroadcastEnabled(enabled) {
    this.broadcastEnabled = enabled === true;
    if (this.broadcastToggleEl) this.broadcastToggleEl.checked = this.broadcastEnabled;
    if (this.containerEl) setAttr(this.containerEl, "data-broadcast", this.broadcastEnabled ? "on" : "off");
    return this.broadcastEnabled;
  }

  isBroadcastEnabled() {
    return this.broadcastEnabled;
  }

  toggleSelect(deviceId, checked) {
    const id = String(deviceId || "");
    if (!id) return false;
    const next = checked === undefined ? !this.selected.has(id) : checked === true;
    if (next) this.selected.add(id);
    else this.selected.delete(id);
    if (this.gridEl) {
      const tile = this.gridEl.querySelector(`[data-device-id="${CSS_escape(id)}"]`);
      if (tile) {
        setAttr(tile, "data-selected", next ? "true" : "false");
        const box = tile.querySelector(".fleet-tile-check");
        if (box) box.checked = next;
      }
    }
    this._hook("onSelect")(id, next, this.getSelectedIds());
    return next;
  }

  selectAll(deviceIds) {
    const ids = Array.isArray(deviceIds) ? deviceIds : this.order;
    this.selected = new Set(ids.map(String).filter((id) => this.devices.has(id)));
    this._render();
    return this.getSelectedIds();
  }

  clearSelection() {
    this.selected.clear();
    this._render();
    return [];
  }

  getSelectedIds() {
    return this.order.filter((id) => this.selected.has(id));
  }

  /**
   * Fan one input event out to every checked tile as a single
   * fleet.broadcast.input message. Requires Broadcast Mode ON and at
   * least one checked tile; otherwise returns {ok:false,error} and
   * sends nothing (never a silent partial/no-op broadcast).
   */
  broadcastInput(input) {
    const kind = isPlainObject(input) && typeof input.kind === "string" ? input.kind : "";
    if (!this.broadcastEnabled) return { ok: false, error: "broadcast_disabled" };
    if (!kind) return { ok: false, error: "invalid_input" };
    const deviceIds = this.getSelectedIds();
    if (deviceIds.length === 0) return { ok: false, error: "no_targets" };
    const msg = {
      v: 1,
      type: "fleet.broadcast.input",
      fleetId: this.fleetId,
      deviceIds,
      input: isPlainObject(input.data) || Array.isArray(input.data) || input.data !== undefined
        ? { kind, data: input.data }
        : { kind },
    };
    if (msg.input.data === undefined) delete msg.input.data;
    this._send(msg);
    this._hook("onBroadcast")(msg);
    return { ok: true, msg };
  }

  /* ---------------- batch jobs ---------------- */

  /**
   * Dispatch a batch job to the given devices (default: current broadcast
   * selection, falling back to every wall tile). Emits one
   * fleet.job.dispatch per target device under a shared jobId.
   */
  dispatchJob(jobType, payload, deviceIds) {
    const type = String(jobType || "").trim();
    if (!type) return { ok: false, error: "invalid_job_type" };
    let targets = Array.isArray(deviceIds)
      ? deviceIds.map(String).filter((id) => this.devices.has(id))
      : this.getSelectedIds();
    if (targets.length === 0) targets = [...this.order];
    if (targets.length === 0) return { ok: false, error: "no_targets" };

    this._jobSeq += 1;
    const jobId = `job-${this._jobSeq}`;
    const legs = new Map();
    for (const deviceId of targets) {
      legs.set(deviceId, { status: "queued", progressPct: null, message: "", timestamp: Date.now() });
    }
    this.jobs.set(jobId, { jobId, jobType: type, legs });

    for (const deviceId of targets) {
      const msg = {
        v: 1,
        type: "fleet.job.dispatch",
        fleetId: this.fleetId,
        jobId,
        deviceId,
        jobType: type,
      };
      if (isPlainObject(payload)) msg.payload = payload;
      this._send(msg);
    }
    this._hook("onJobDispatch")(jobId, type, [...targets]);
    this._render();
    return { ok: true, jobId, targets: [...targets] };
  }

  /** Alias matching the "Batch Job runner" wording. */
  runJob(jobType, payload, deviceIds) {
    return this.dispatchJob(jobType, payload, deviceIds);
  }

  /** Apply an inbound fleet.job.status message to the matching leg. */
  applyJobStatus(statusMsg) {
    if (!isPlainObject(statusMsg) || statusMsg.type !== "fleet.job.status") return false;
    const job = this.jobs.get(String(statusMsg.jobId || ""));
    const deviceId = String(statusMsg.deviceId || "");
    if (!job || !job.legs.has(deviceId)) return false;
    const status = FLEET_JOB_STATUSES.includes(statusMsg.status) ? statusMsg.status : "running";
    const leg = job.legs.get(deviceId);
    leg.status = status;
    leg.progressPct = clamp01OrNull(statusMsg.progressPct);
    leg.message = typeof statusMsg.message === "string" ? statusMsg.message : leg.message;
    leg.timestamp = Number.isFinite(Number(statusMsg.timestamp)) ? Number(statusMsg.timestamp) : Date.now();
    this._hook("onJobStatus")({ jobId: job.jobId, deviceId, ...leg });
    this._render();
    return true;
  }

  /** Cancel queued/running legs locally (queued legs never reach agents). */
  cancelJob(jobId) {
    const job = this.jobs.get(String(jobId || ""));
    if (!job) return false;
    for (const leg of job.legs.values()) {
      if (leg.status === "queued" || leg.status === "running") leg.status = "cancelled";
    }
    this._hook("onJobCancel")(job.jobId);
    this._render();
    return true;
  }

  getJob(jobId) {
    const job = this.jobs.get(String(jobId || ""));
    if (!job) return null;
    return {
      jobId: job.jobId,
      jobType: job.jobType,
      legs: [...job.legs.entries()].map(([deviceId, leg]) => ({ deviceId, ...leg })),
    };
  }

  getJobLegStatus(jobId, deviceId) {
    const job = this.jobs.get(String(jobId || ""));
    const leg = job ? job.legs.get(String(deviceId || "")) : null;
    return leg ? { ...leg } : null;
  }

  /** Route inbound control messages (fleet.job.status / presence) here. */
  handleMessage(msg) {
    if (!isPlainObject(msg)) return false;
    if (msg.type === "fleet.job.status") return this.applyJobStatus(msg);
    if (msg.type === "fleet.device.update" || msg.type === "fleet.thumb") {
      this.upsertDevice(msg);
      return true;
    }
    return false;
  }

  getState() {
    return {
      fleetId: this.fleetId,
      layout: this.layout,
      columns: this.getColumns(),
      broadcastEnabled: this.broadcastEnabled,
      deviceIds: [...this.order],
      selectedIds: this.getSelectedIds(),
      promotedId: this.promotedId,
      jobIds: [...this.jobs.keys()],
    };
  }

  /* ---------------- DOM construction ---------------- */

  _build() {
    const doc = this.doc;
    if (!doc || !this.containerEl) return;
    const host = this.containerEl;
    clearChildren(host);
    setAttr(host, "data-fleet-wall", "1");
    setAttr(host, "data-layout", this.layout);
    setAttr(host, "data-broadcast", this.broadcastEnabled ? "on" : "off");

    // Toolbar: layout picker + Broadcast Mode toggle + broadcast send + job runner.
    const toolbar = elOf(doc, "div", "fleet-toolbar");
    this.layoutSelectEl = elOf(doc, "select", "fleet-layout-select");
    if (this.layoutSelectEl) {
      this.layoutSelectEl.setAttribute("aria-label", "Wall layout");
      for (const layout of FLEET_GRID_LAYOUTS) {
        const opt = elOf(doc, "option", "", layout === "auto" ? "Auto" : layout);
        if (opt) {
          opt.value = layout;
          this.layoutSelectEl.appendChild(opt);
        }
      }
      this.layoutSelectEl.value = this.layout;
      on(this.layoutSelectEl, "change", () => this.setLayout(this.layoutSelectEl.value));
    }

    const broadcastLabel = elOf(doc, "label", "fleet-broadcast-toggle");
    this.broadcastToggleEl = elOf(doc, "input", "fleet-broadcast-checkbox");
    if (this.broadcastToggleEl) {
      this.broadcastToggleEl.type = "checkbox";
      this.broadcastToggleEl.checked = this.broadcastEnabled;
      on(this.broadcastToggleEl, "change", () => this.setBroadcastEnabled(this.broadcastToggleEl.checked));
    }
    if (broadcastLabel && this.broadcastToggleEl) {
      broadcastLabel.appendChild(this.broadcastToggleEl);
      broadcastLabel.appendChild(elOf(doc, "span", "fleet-broadcast-label", "Broadcast Mode"));
    }

    this.broadcastKindEl = elOf(doc, "input", "fleet-broadcast-kind");
    if (this.broadcastKindEl) {
      this.broadcastKindEl.type = "text";
      this.broadcastKindEl.value = "key";
      this.broadcastKindEl.setAttribute("aria-label", "Broadcast input kind");
    }
    const broadcastBtn = elOf(doc, "button", "fleet-broadcast-send", "发送广播输入");
    if (broadcastBtn) {
      broadcastBtn.type = "button";
      on(broadcastBtn, "click", () => {
        const kind = this.broadcastKindEl ? String(this.broadcastKindEl.value || "").trim() : "";
        this.broadcastInput({ kind: kind || "key", data: {} });
      });
    }

    this.jobTypeEl = elOf(doc, "select", "fleet-job-type");
    if (this.jobTypeEl) {
      this.jobTypeEl.setAttribute("aria-label", "Batch job type");
      for (const t of FLEET_JOB_TYPES) {
        const opt = elOf(doc, "option", "", t);
        if (opt) {
          opt.value = t;
          this.jobTypeEl.appendChild(opt);
        }
      }
    }
    const jobBtn = elOf(doc, "button", "fleet-job-dispatch", "执行批量任务");
    if (jobBtn) {
      jobBtn.type = "button";
      on(jobBtn, "click", () => {
        const jobType = this.jobTypeEl ? this.jobTypeEl.value : "wol";
        this.dispatchJob(jobType, {});
      });
    }

    if (toolbar) {
      if (this.layoutSelectEl) toolbar.appendChild(this.layoutSelectEl);
      if (broadcastLabel) toolbar.appendChild(broadcastLabel);
      if (this.broadcastKindEl) toolbar.appendChild(this.broadcastKindEl);
      if (broadcastBtn) toolbar.appendChild(broadcastBtn);
      if (this.jobTypeEl) toolbar.appendChild(this.jobTypeEl);
      if (jobBtn) toolbar.appendChild(jobBtn);
      host.appendChild(toolbar);
    }

    this.gridEl = elOf(doc, "div", "fleet-grid");
    if (this.gridEl) {
      this.gridEl.setAttribute("role", "list");
      on(this.gridEl, "keydown", (ev) => this._onGridKeydown(ev));
      host.appendChild(this.gridEl);
    }
    this._applyLayout();
  }

  _onGridKeydown(ev) {
    if (!ev || typeof ev.key !== "string") return;
    if (ev.key === "Escape") {
      this.returnToWall();
      return;
    }
    const n = Number.parseInt(ev.key, 10);
    if (Number.isInteger(n) && n >= 1 && n <= 9 && this.order[n - 1]) {
      this.promote(this.order[n - 1]);
    }
  }

  _render() {
    if (!this.doc || !this.gridEl) {
      if (this.containerEl) this._applyLayout();
      return;
    }
    const doc = this.doc;
    clearChildren(this.gridEl);

    for (const deviceId of this.order) {
      const dev = this.devices.get(deviceId);
      const tile = elOf(doc, "div", "fleet-tile");
      if (!tile) continue;
      setAttr(tile, "data-device-id", deviceId);
      setAttr(tile, "data-online", dev.online ? "true" : "false");
      setAttr(tile, "data-selected", this.selected.has(deviceId) ? "true" : "false");
      setAttr(tile, "data-promoted", this.promotedId === deviceId ? "true" : "false");
      tile.setAttribute("role", "button");
      tile.setAttribute("tabindex", "0");
      tile.setAttribute("aria-label", dev.name);

      // Broadcast checkbox (checking it never promotes the tile).
      const checkLabel = elOf(doc, "label", "fleet-tile-check-label");
      const box = elOf(doc, "input", "fleet-tile-check");
      if (box) {
        box.type = "checkbox";
        box.checked = this.selected.has(deviceId);
        setAttr(box, "data-device-id", deviceId);
        on(box, "change", () => this.toggleSelect(deviceId, box.checked));
        on(box, "click", (ev) => {
          if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        });
      }
      if (checkLabel && box) checkLabel.appendChild(box);

      const nameEl = elOf(doc, "span", "fleet-tile-name", dev.name);

      let thumbEl;
      if (dev.thumb) {
        thumbEl = elOf(doc, "img", "fleet-thumb");
        if (thumbEl) {
          thumbEl.src = dev.thumb;
          thumbEl.alt = dev.name;
        }
      } else {
        thumbEl = elOf(doc, "div", "fleet-thumb fleet-thumb-empty", dev.online ? "" : "离线");
      }

      const badges = elOf(doc, "span", "fleet-tile-badges");
      const onlineBadge = elOf(doc, "span", "fleet-badge fleet-badge-online", dev.online ? "在线" : "离线");
      const fpsBadge = elOf(doc, "span", "fleet-badge fleet-badge-fps", dev.fps == null ? "-- fps" : `${Math.round(dev.fps)} fps`);
      const rttBadge = elOf(doc, "span", "fleet-badge fleet-badge-rtt", dev.rttMs == null ? "-- ms" : `${Math.round(dev.rttMs)} ms`);
      if (onlineBadge) setAttr(onlineBadge, "data-online", dev.online ? "true" : "false");
      if (badges) {
        if (onlineBadge) badges.appendChild(onlineBadge);
        if (fpsBadge) badges.appendChild(fpsBadge);
        if (rttBadge) badges.appendChild(rttBadge);
      }

      // Latest batch-job leg status for this tile, if any job targets it.
      let jobStatusEl = null;
      for (const job of this.jobs.values()) {
        const leg = job.legs.get(deviceId);
        if (leg) {
          jobStatusEl = elOf(doc, "span", "fleet-tile-job-status", `${job.jobType}: ${leg.status}`);
          setAttr(jobStatusEl, "data-job-id", job.jobId);
          setAttr(jobStatusEl, "data-job-status", leg.status);
          break;
        }
      }

      if (checkLabel) tile.appendChild(checkLabel);
      if (nameEl) tile.appendChild(nameEl);
      if (thumbEl) tile.appendChild(thumbEl);
      if (badges) tile.appendChild(badges);
      if (jobStatusEl) tile.appendChild(jobStatusEl);

      on(tile, "click", (ev) => {
        // Clicks on the checkbox belong to broadcast selection only.
        const t = ev && ev.target;
        if (t && typeof t.className === "string" && t.className.includes("fleet-tile-check")) return;
        this.promote(deviceId);
      });
      on(tile, "keydown", (ev) => {
        if (ev && (ev.key === "Enter" || ev.key === " ")) this.promote(deviceId);
      });

      this.gridEl.appendChild(tile);
    }
    this._applyLayout();
  }
}

/** CSS.escape may be absent in happy-dom; device ids here are server-minted. */
function CSS_escape(id) {
  const s = String(id);
  if (typeof CSS !== "undefined" && CSS && typeof CSS.escape === "function") return CSS.escape(s);
  return s.replace(/["\\]/g, "\\$&");
}

/* ================================================================== */
/* RemoteAppDockUI — Seamless RemoteApp Dock                          */
/* ================================================================== */

export class RemoteAppDockUI {
  /**
   * @param {object} [opts]
   * @param {Document} [opts.doc]
   * @param {Element}  [opts.containerEl]         dock mount point (optional)
   * @param {(msg:object)=>void} [opts.send]
   * @param {object}   [opts.hooks]               onLaunch/onFocus/onPin/onSend/onError
   * @param {string}   [opts.deviceId]            device whose catalog is shown
   * @param {string}   [opts.roomId]              active room for launch/action verbs
   */
  constructor(opts = {}) {
    this.doc = resolveDoc(opts);
    this.containerEl = opts.containerEl || null;
    this.hooks = opts.hooks || {};
    this._sendFn = typeof opts.send === "function" ? opts.send : null;
    this.deviceId = String(opts.deviceId || "");
    this.roomId = String(opts.roomId || "");

    this.catalog = new Map(); // appId -> normalized entry (current device)
    this.pinsByDevice = new Map(); // deviceId -> Set<appId> (server truth mirrored locally)
    this.statusByApp = new Map(); // appId -> { appId, status, pid, lastAction, error, updatedAt }
    this.lastAck = null;
    this.onAck = typeof opts.onAck === "function" ? opts.onAck : null;
    this.query = "";

    if (Array.isArray(opts.apps)) this.setCatalog(opts.apps, this.deviceId);
    this._build();
    this._render();
  }

  _hook(name) {
    const fn = this.hooks[name];
    return typeof fn === "function" ? fn : () => {};
  }

  _send(msg) {
    try {
      if (this._sendFn) this._sendFn(msg);
      else this._hook("onSend")(msg);
    } catch {
      /* never throw into click handlers */
    }
    return msg;
  }

  _pinsFor(deviceId) {
    const key = String(deviceId || this.deviceId || "");
    if (!this.pinsByDevice.has(key)) this.pinsByDevice.set(key, new Set());
    return this.pinsByDevice.get(key);
  }

  /** Switch the device whose catalog/pins the dock displays. */
  setDevice(deviceId, apps) {
    this.deviceId = String(deviceId || "");
    if (Array.isArray(apps)) this.setCatalog(apps, this.deviceId);
    else this._render();
    return this.deviceId;
  }

  setRoomId(roomId) {
    this.roomId = String(roomId || "");
    return this.roomId;
  }

  /**
   * Replace the catalog (agent app.catalog.report or REST list shape).
   * Entries flagged pinned:true seed this device's pin set; other devices'
   * pins are preserved untouched.
   */
  setCatalog(apps, deviceId) {
    const key = String(deviceId || this.deviceId || "");
    if (deviceId !== undefined) this.deviceId = key;
    const pins = this._pinsFor(key);
    this.catalog = new Map();
    for (const raw of Array.isArray(apps) ? apps : []) {
      const app = normalizeRemoteApp(raw);
      if (!app || this.catalog.has(app.appId)) continue;
      if (app.pinned) pins.add(app.appId);
      app.pinned = pins.has(app.appId);
      const prevStatus = this.statusByApp.get(app.appId);
      if (prevStatus) {
        if (app.running && prevStatus.status === "closed") {
          this.statusByApp.set(app.appId, { ...prevStatus, status: "running", error: null });
        } else if (!app.running && prevStatus.status === "running") {
          this.statusByApp.set(app.appId, { ...prevStatus, status: "closed", pid: null });
        }
      }
      this.catalog.set(app.appId, app);
    }
    this._render();
    return this.getApps();
  }

  getAppStatus(appId) {
    const rec = this.statusByApp.get(String(appId || ""));
    return rec ? { ...rec } : null;
  }

  getAllAppStatuses() {
    const out = {};
    for (const [id, rec] of this.statusByApp.entries()) out[id] = { ...rec };
    return out;
  }

  getApps() {
    return [...this.catalog.values()].map((a) => ({ ...a }));
  }

  getApp(appId) {
    const app = this.catalog.get(String(appId || ""));
    return app ? { ...app } : null;
  }

  getPinnedAppIds(deviceId) {
    return [...this._pinsFor(deviceId)];
  }

  isPinned(appId, deviceId) {
    return this._pinsFor(deviceId).has(String(appId || ""));
  }

  /** Pure filter used by both the search box and tests. */
  filterApps(query = this.query) {
    const q = String(query ?? "").trim().toLowerCase();
    const all = this.getApps();
    if (!q) return all;
    return all.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.appId.toLowerCase().includes(q) ||
        String(a.path || "").toLowerCase().includes(q),
    );
  }

  setQuery(query) {
    this.query = String(query ?? "");
    if (this.searchEl) this.searchEl.value = this.query;
    this._render();
    return this.filterApps().map((a) => a.appId);
  }

  togglePin(appId) {
    const id = String(appId || "");
    const app = this.catalog.get(id);
    if (!app) return { ok: false, error: "app_not_found" };
    const pins = this._pinsFor(this.deviceId);
    const pinned = !pins.has(id);
    if (pinned) pins.add(id);
    else pins.delete(id);
    app.pinned = pinned;
    const msg = { v: 1, type: "app.pin", deviceId: this.deviceId, appId: id, pinned };
    this._send(msg);
    this._hook("onPin")(id, pinned);
    this._render();
    return { ok: true, pinned, msg };
  }

  pinApp(appId) {
    if (!this.isPinned(appId)) return this.togglePin(appId);
    return { ok: true, pinned: true };
  }

  unpinApp(appId) {
    if (this.isPinned(appId)) return this.togglePin(appId);
    return { ok: true, pinned: false };
  }

  /** One-click seamless launch: the app appears in the live stream. */
  launchApp(appId, args) {
    const id = String(appId || "");
    if (!this.catalog.has(id)) {
      this._hook("onError")("app_not_found", id);
      return { ok: false, error: "app_not_found" };
    }
    const msg = { v: 1, type: "app.launch", roomId: this.roomId, deviceId: this.deviceId, appId: id };
    if (Array.isArray(args) && args.length > 0) msg.args = args.map(String);
    this._send(msg);
    this._hook("onLaunch")(id, msg);
    return { ok: true, msg };
  }

  focusApp(appId) {
    return this._actOnApp(appId, "focus");
  }

  closeApp(appId) {
    return this._actOnApp(appId, "close");
  }

  _actOnApp(appId, action) {
    const id = String(appId || "");
    if (!this.catalog.has(id)) {
      this._hook("onError")("app_not_found", id);
      return { ok: false, error: "app_not_found" };
    }
    const msg = { v: 1, type: "app.action", roomId: this.roomId, deviceId: this.deviceId, appId: id, action };
    this._send(msg);
    if (action === "focus") this._hook("onFocus")(id, msg);
    return { ok: true, msg };
  }

  /** Route inbound app.catalog.report / app.pin / app.launch.ack / app.action.ack messages into the dock. */
  handleMessage(msg) {
    if (!isPlainObject(msg)) return false;
    if (msg.type === "app.catalog.report") {
      this.setCatalog(msg.apps, msg.deviceId);
      return true;
    }
    if (msg.type === "app.pin") {
      const deviceId = String(msg.deviceId || this.deviceId);
      const appId = String(msg.appId || "");
      const pins = this._pinsFor(deviceId);
      if (msg.pinned === true) pins.add(appId);
      else pins.delete(appId);
      const app = this.catalog.get(appId);
      if (app && deviceId === this.deviceId) app.pinned = pins.has(appId);
      this._render();
      return true;
    }
    if (msg.type === "app.launch.ack" || msg.type === "app.action.ack") {
      const appId = String(msg.appId || "");
      if (!appId) return false;
      const isLaunch = msg.type === "app.launch.ack";
      const lastAction = isLaunch ? "launch" : String(msg.action || "action");
      const rawState = typeof msg.state === "string" ? msg.state.trim().toLowerCase() : "";
      const errText = msg.error != null && String(msg.error).trim() ? String(msg.error).trim() : null;
      const ok = msg.ok !== false && rawState !== "failed" && rawState !== "error" && !errText;
      const prev = this.statusByApp.get(appId) || null;

      let status = "running";
      if (!ok) {
        status = "error";
      } else if (!isLaunch && (lastAction === "close" || rawState === "closed" || rawState === "stopped")) {
        status = "closed";
      } else if (rawState === "closed" || rawState === "stopped") {
        status = "closed";
      }

      let pid = null;
      if (typeof msg.pid === "number" && Number.isFinite(msg.pid) && msg.pid > 0) {
        pid = msg.pid;
      } else if (status === "running" && msg.pid === undefined && prev && typeof prev.pid === "number") {
        pid = prev.pid;
      }

      const updatedAt = typeof msg.updatedAt === "number" && Number.isFinite(msg.updatedAt) ? msg.updatedAt : Date.now();
      const record = {
        appId,
        type: msg.type,
        ok,
        status,
        pid,
        lastAction,
        error: ok ? null : (errText || rawState || "failed"),
        updatedAt,
      };
      this.statusByApp.set(appId, record);
      this.lastAck = { ...record };

      const app = this.catalog.get(appId);
      if (app) {
        if (status === "running") app.running = true;
        else if (status === "closed") app.running = false;
        else if (isLaunch) app.running = false;
      }

      if (this.onAck) {
        try { this.onAck({ ...record }, msg); } catch { /* ignore */ }
      }
      this._hook("onAck")({ ...record }, msg);
      this._render();
      return true;
    }
    return false;
  }

  getState() {
    return {
      deviceId: this.deviceId,
      roomId: this.roomId,
      query: this.query,
      appIds: [...this.catalog.keys()],
      visibleAppIds: this.filterApps().map((a) => a.appId),
      pinnedAppIds: this.getPinnedAppIds(),
      appStatuses: this.getAllAppStatuses(),
      lastAck: this.lastAck ? { ...this.lastAck } : null,
    };
  }

  /* ---------------- DOM ---------------- */

  _build() {
    const doc = this.doc;
    if (!doc || !this.containerEl) return;
    const host = this.containerEl;
    clearChildren(host);
    setAttr(host, "data-remoteapp-dock", "1");
    setAttr(host, "data-device-id", this.deviceId);

    this.searchEl = elOf(doc, "input", "remoteapp-search");
    if (this.searchEl) {
      this.searchEl.type = "search";
      this.searchEl.placeholder = "搜索应用…";
      this.searchEl.setAttribute("aria-label", "搜索应用");
      on(this.searchEl, "input", () => this.setQuery(this.searchEl.value));
      host.appendChild(this.searchEl);
    }

    this.feedbackEl = elOf(doc, "div", "remoteapp-feedback");
    if (this.feedbackEl) {
      this.feedbackEl.hidden = true;
      this.feedbackEl.setAttribute("role", "status");
      host.appendChild(this.feedbackEl);
    }

    this.pinnedEl = elOf(doc, "div", "remoteapp-pinned");
    if (this.pinnedEl) {
      this.pinnedEl.setAttribute("aria-label", "已固定应用");
      host.appendChild(this.pinnedEl);
    }

    this.listEl = elOf(doc, "div", "remoteapp-list");
    if (this.listEl) host.appendChild(this.listEl);
  }

  _formatStatusLabel(statusRec) {
    if (!statusRec) return "";
    if (statusRec.status === "running") {
      return statusRec.pid ? `运行中 · PID ${statusRec.pid}` : "运行中";
    }
    if (statusRec.status === "closed") return "已关闭";
    return statusRec.error ? `错误: ${statusRec.error}` : "失败";
  }

  _formatFeedbackText(ack) {
    if (!ack) return "";
    const app = this.catalog.get(ack.appId);
    const label = app ? app.name : ack.appId;
    if (ack.ok) {
      if (ack.lastAction === "launch") {
        return ack.pid ? `${label} 已启动 (PID ${ack.pid})` : `${label} 已启动`;
      }
      if (ack.status === "closed") return `${label} 已关闭`;
      return `${label} (${ack.lastAction}) 成功`;
    }
    return `${label} (${ack.lastAction}) 失败: ${ack.error || "error"}`;
  }

  _appRow(doc, app) {
    const row = elOf(doc, "div", "remoteapp-item");
    if (!row) return null;
    const statusRec = this.statusByApp.get(app.appId) || null;
    setAttr(row, "data-app-id", app.appId);
    setAttr(row, "data-pinned", app.pinned ? "true" : "false");
    setAttr(row, "data-running", app.running ? "true" : "false");
    if (statusRec) {
      setAttr(row, "data-status", statusRec.status);
      if (statusRec.pid != null) setAttr(row, "data-pid", String(statusRec.pid));
    }

    const nameEl = elOf(doc, "span", "remoteapp-name", app.name);
    if (nameEl) row.appendChild(nameEl);

    if (statusRec) {
      const pill = elOf(doc, "span", `remoteapp-status-pill is-${statusRec.status}`, this._formatStatusLabel(statusRec));
      if (pill) {
        setAttr(pill, "data-app-id", app.appId);
        setAttr(pill, "data-status", statusRec.status);
        if (statusRec.pid != null) setAttr(pill, "data-pid", String(statusRec.pid));
        row.appendChild(pill);
      }
    } else if (app.running) {
      const badge = elOf(doc, "span", "remoteapp-running-badge", "运行中");
      if (badge) row.appendChild(badge);
    }

    const pinBtn = elOf(doc, "button", "remoteapp-pin", app.pinned ? "取消固定" : "固定");
    if (pinBtn) {
      pinBtn.type = "button";
      setAttr(pinBtn, "data-app-id", app.appId);
      setAttr(pinBtn, "aria-pressed", app.pinned ? "true" : "false");
      on(pinBtn, "click", () => this.togglePin(app.appId));
      row.appendChild(pinBtn);
    }

    const launchBtn = elOf(doc, "button", "remoteapp-launch", "启动");
    if (launchBtn) {
      launchBtn.type = "button";
      setAttr(launchBtn, "data-app-id", app.appId);
      on(launchBtn, "click", () => this.launchApp(app.appId));
      row.appendChild(launchBtn);
    }

    if (app.running) {
      const focusBtn = elOf(doc, "button", "remoteapp-focus", "聚焦");
      if (focusBtn) {
        focusBtn.type = "button";
        setAttr(focusBtn, "data-app-id", app.appId);
        on(focusBtn, "click", () => this.focusApp(app.appId));
        row.appendChild(focusBtn);
      }
    }
    return row;
  }

  _render() {
    if (!this.doc) return;
    if (this.containerEl) setAttr(this.containerEl, "data-device-id", this.deviceId);
    const doc = this.doc;

    if (this.feedbackEl) {
      if (this.lastAck) {
        this.feedbackEl.hidden = false;
        setAttr(this.feedbackEl, "data-status", this.lastAck.ok ? "ok" : "error");
        setAttr(this.feedbackEl, "data-app-id", this.lastAck.appId);
        this.feedbackEl.className = `remoteapp-feedback ${this.lastAck.ok ? "is-ok" : "is-error"}`;
        this.feedbackEl.textContent = this._formatFeedbackText(this.lastAck);
      } else {
        this.feedbackEl.hidden = true;
        this.feedbackEl.textContent = "";
      }
    }

    if (this.pinnedEl) {
      clearChildren(this.pinnedEl);
      const pins = this._pinsFor(this.deviceId);
      for (const appId of pins) {
        const app = this.catalog.get(appId);
        const chip = elOf(doc, "button", "remoteapp-pinned-chip", app ? app.name : appId);
        if (!chip) continue;
        chip.type = "button";
        setAttr(chip, "data-app-id", appId);
        on(chip, "click", () => {
          if (app && app.running) this.focusApp(appId);
          else this.launchApp(appId);
        });
        this.pinnedEl.appendChild(chip);
      }
    }

    if (this.listEl) {
      clearChildren(this.listEl);
      for (const app of this.filterApps()) {
        const row = this._appRow(doc, app);
        if (row) this.listEl.appendChild(row);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Namespace export (ES module + window.YoYoFleetWallV8)              */
/* ------------------------------------------------------------------ */

export const YoYoFleetWallV8 = {
  FleetWallUI,
  RemoteAppDockUI,
  FLEET_GRID_LAYOUTS,
  FLEET_JOB_STATUSES,
  FLEET_JOB_TYPES,
  normalizeGridLayout,
  gridColumnsFor,
  normalizeFleetDevice,
  normalizeRemoteApp,
};

if (typeof window !== "undefined" && window) {
  window.YoYoFleetWallV8 = YoYoFleetWallV8;
}

export default YoYoFleetWallV8;
