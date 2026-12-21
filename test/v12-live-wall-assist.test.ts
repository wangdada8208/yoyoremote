/**
 * v12 Live Device Wall Pro + Quick-Assist Modal tests.
 * Run via: TMPDIR=/tmp node --test test/v12-live-wall-assist.test.ts
 *
 * Uses a tiny deterministic fake DOM (the happy-dom import hangs under
 * swarm contention in this environment; the pre-existing v11 happy-dom
 * suite hangs identically). The fake covers exactly the DOM surface the
 * two UMD scripts use: createElement/createTextNode, attributes, classList,
 * append/remove, textContent, querySelector(All) with .class / [attr] /
 * [attr="v"] / descendant selectors, listeners, style/value/checked/disabled.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const wallSrc = readFileSync(join(here, "..", "apps", "controller", "v12-device-wall-pro.js"), "utf8");
const modalSrc = readFileSync(join(here, "..", "apps", "controller", "v12-quick-assist-modal.js"), "utf8");
const cssSrc = readFileSync(join(here, "..", "apps", "controller", "v12-styles.css"), "utf8");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadVm(src: string, globalName: string): any {
  const sandbox: Record<string, unknown> = { window: {}, URL, crypto: globalThis.crypto };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: `${globalName}.js` });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox.window as any)[globalName];
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadCjs(src: string): any {
  const sandbox: Record<string, unknown> = { window: {}, module: { exports: {} }, URL, crypto: globalThis.crypto };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: "cjs.js" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox.module as any).exports;
}

// ---------------------------------------------------------------------------
// Minimal fake DOM
// ---------------------------------------------------------------------------

class FakeText {
  nodeType = 3;
  parentNode: FakeElement | null = null;
  textContent: string;
  constructor(text: string) { this.textContent = text; }
}

class FakeElement {
  nodeType = 1;
  children: Array<FakeElement | FakeText> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  parentNode: FakeElement | null = null;
  style: Record<string, string> = {};
  className = "";
  value = "";
  checked = false;
  disabled = false;
  type = "";
  tagName: string;
  private _text = "";
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get firstChild() { return this.children[0] ?? null; }
  appendChild(c: FakeElement | FakeText) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c: FakeElement | FakeText) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); if (k === "class") this.className = String(v); }
  getAttribute(k: string) { return this.attributes.has(k) ? this.attributes.get(k)! : null; }
  removeAttribute(k: string) { this.attributes.delete(k); if (k === "class") this.className = ""; }
  private classes() { return this.className.split(/\s+/).filter(Boolean); }
  get classList() {
    const self = this;
    return {
      add: (c: string) => { if (!self.classes().includes(c)) self.className = (self.className ? self.className + " " : "") + c; },
      remove: (c: string) => { self.className = self.classes().filter((x) => x !== c).join(" "); },
      contains: (c: string) => self.classes().includes(c),
    };
  }
  set textContent(v: string) { this.children = []; this._text = String(v); }
  get textContent() {
    if (this.children.length) return this.children.map((c) => c.textContent).join("");
    return this._text;
  }
  addEventListener(t: string, fn: (ev: unknown) => void) {
    if (!this.listeners.has(t)) this.listeners.set(t, []);
    this.listeners.get(t)!.push(fn);
  }
  dispatchEvent(ev: { type: string }) {
    for (const fn of this.listeners.get(ev.type) ?? []) fn({ ...ev, target: this });
    return true;
  }
  querySelector(sel: string) { return queryAll(this, sel)[0] ?? null; }
  querySelectorAll(sel: string) { return queryAll(this, sel); }
}

function descendants(el: FakeElement): Array<FakeElement | FakeText> {
  const out: Array<FakeElement | FakeText> = [];
  const walk = (n: FakeElement | FakeText) => {
    for (const c of n instanceof FakeElement ? n.children : []) { out.push(c); walk(c); }
  };
  walk(el);
  return out;
}
function matches(el: FakeElement, simple: string): boolean {
  if (simple.startsWith(".")) return el.className.split(/\s+/).includes(simple.slice(1));
  const m = simple.match(/^\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]$/);
  if (m) {
    const v = el.getAttribute(m[1]);
    return m[2] === undefined ? v !== null : v === m[2];
  }
  return el.tagName === simple.toUpperCase();
}
function queryAll(root: FakeElement, sel: string): FakeElement[] {
  const parts = sel.trim().split(/\s+/).filter(Boolean);
  let current: FakeElement[] = [root];
  for (const part of parts) {
    const next: FakeElement[] = [];
    for (const base of current) {
      for (const d of descendants(base)) {
        if (d instanceof FakeElement && matches(d, part)) next.push(d);
      }
    }
    current = next;
  }
  return current;
}

class FakeDocument {
  body = new FakeElement("body");
  hidden = false;
  createElement(t: string) { return new FakeElement(t); }
  createTextNode(t: string) { return new FakeText(t); }
}

function makeStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
  };
}

function makeWallDom() {
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  return { doc, container, api: loadVm(wallSrc, "YoYoDeviceWallProV12") };
}
function makeModalDom() {
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  return { doc, container, api: loadVm(modalSrc, "YoYoQuickAssistModalV12") };
}

const DEVICES = [
  { id: "dev-1", name: "Living Room PC", os: "Windows 11", online: true, rttMs: 18, group: "Home" },
  { id: "dev-2", name: "Office Mac", os: "macOS", online: true, rttMs: 42, group: "Work" },
  { id: "dev-3", name: "Old Laptop", os: "Linux", online: false, rttMs: null, group: "Home" },
  { id: "dev-4", name: "Phone", os: "Android", online: true, rttMs: 130 },
];

describe("v12 UMD & CSS contract", () => {
  it("loads both scripts as classic UMD with zero ESM syntax", () => {
    for (const src of [wallSrc, modalSrc]) {
      assert.equal(/^\s*(import|export)\s/m.test(src), false, "must contain zero ESM syntax");
    }
    const wallVm = loadVm(wallSrc, "YoYoDeviceWallProV12");
    const wallCjs = loadCjs(wallSrc);
    const modalVm = loadVm(modalSrc, "YoYoQuickAssistModalV12");
    const modalCjs = loadCjs(modalSrc);
    for (const api of [wallVm, wallCjs]) {
      assert.equal(typeof api.DeviceWallProV12, "function");
      assert.equal(typeof api.filterDevices, "function");
      assert.equal(api.thumbnailUrl("a b"), "/api/v1/devices/a%20b/thumbnail");
    }
    for (const api of [modalVm, modalCjs]) {
      assert.equal(typeof api.QuickAssistModalV12, "function");
      assert.equal(api.formatCode("123456789"), "123 456 789");
    }
  });

  it("ships dark-glass styles for wall, modal, TTL bar and consent banner", () => {
    assert.match(cssSrc, /backdrop-filter:\s*blur/);
    assert.match(cssSrc, /\.yy12-device-wall-pro/);
    assert.match(cssSrc, /\.yy12-device-card/);
    assert.match(cssSrc, /\.yy12-thumb/);
    assert.match(cssSrc, /\.yy12-status-dot/);
    assert.match(cssSrc, /\.yy12-rtt-pill/);
    assert.match(cssSrc, /\.yy12-os-badge/);
    assert.match(cssSrc, /\.yy12-fav-btn/);
    assert.match(cssSrc, /\.yy12-wall-grid-2x2/);
    assert.match(cssSrc, /\.yy12-wall-grid-3x3/);
    assert.match(cssSrc, /\.yy12-quick-assist-modal/);
    assert.match(cssSrc, /\.yy12-qa-code/);
    assert.match(cssSrc, /\.yy12-ttl-bar/);
    assert.match(cssSrc, /\.yy12-consent-banner/);
    assert.match(cssSrc, /\.yy12-revoke-btn/);
    assert.match(cssSrc, /prefers-reduced-motion/);
  });
});

describe("DeviceWallProV12 filtering: group / favorite / search", () => {
  it("filters by All, Favorites, custom groups, and search (incl. alias + note)", () => {
    const { doc, container, api } = makeWallDom();
    const wall = new api.DeviceWallProV12({ document: doc, storage: makeStorage() });
    wall.mount(container);
    wall.setDevices(DEVICES);

    assert.deepEqual([...wall.getGroups()], ["all", "favorites", "Home", "Work"]);
    assert.equal(wall.getVisibleDevices().length, 4);

    wall.setGroup("Home");
    assert.deepEqual([...wall.getVisibleDevices().map((d: any) => d.id)], ["dev-1", "dev-3"]);

    wall.setGroup("all");
    wall.toggleFavorite("dev-2");
    wall.setGroup("favorites");
    assert.deepEqual([...wall.getVisibleDevices().map((d: any) => d.id)], ["dev-2"]);
    wall.setGroup("all");
    wall.setSearch("mac");
    assert.deepEqual([...wall.getVisibleDevices().map((d: any) => d.id)], ["dev-2"]);
    wall.setSearch("WINDOWS");
    assert.deepEqual([...wall.getVisibleDevices().map((d: any) => d.id)], ["dev-1"]);

    wall.setAlias("dev-4", "Gaming Phone");
    wall.setNote("dev-4", "emulator rig in closet");
    wall.setSearch("gaming");
    assert.deepEqual([...wall.getVisibleDevices().map((d: any) => d.id)], ["dev-4"]);
    wall.setSearch("closet");
    assert.deepEqual([...wall.getVisibleDevices().map((d: any) => d.id)], ["dev-4"]);
    wall.setSearch("no-such-device");
    assert.equal(wall.getVisibleDevices().length, 0);
    assert.ok(container.querySelector(".yy12-wall-empty"));

    const filtered = api.filterDevices(DEVICES, { group: "Work", search: "" });
    assert.deepEqual([...filtered.map((d: any) => d.id)], ["dev-2"]);
    wall.destroy();
  });

  it("renders cards with OS badge, RTT pill, status dot and favorite star", () => {
    const { doc, container, api } = makeWallDom();
    const wall = new api.DeviceWallProV12({ document: doc, storage: makeStorage() });
    const root = wall.mount(container);
    wall.setDevices(DEVICES);
    const card = root.querySelector('[data-device-id="dev-1"]') as unknown as FakeElement;
    assert.ok(card);
    assert.equal(card.getAttribute("data-online"), "true");
    assert.match(card.querySelector('[data-role="os-badge"]')!.textContent, /Windows/);
    assert.equal(card.querySelector('[data-role="rtt"]')!.textContent, "18ms");
    assert.equal(card.querySelector('[data-role="rtt"]')!.getAttribute("data-health"), "good");
    assert.equal(card.querySelector('[data-role="status-dot"]')!.getAttribute("data-status"), "online");
    const offline = root.querySelector('[data-device-id="dev-3"]') as unknown as FakeElement;
    assert.equal(offline.querySelector('[data-role="status-dot"]')!.getAttribute("data-status"), "offline");
    assert.equal(offline.querySelector('[data-role="rtt"]')!.textContent, "--");
    assert.equal((offline.querySelector('[data-role="instant-control"]') as unknown as FakeElement).disabled, true);
    assert.equal((offline.querySelector('[data-role="wol"]') as unknown as FakeElement).disabled, false);
    wall.destroy();
  });
});

describe("DeviceWallProV12 alias, notes, favorites persistence", () => {
  it("persists alias/notes/favorite/group to storage and reloads in a fresh instance", () => {
    const storage = makeStorage();
    const { doc, api } = makeWallDom();
    const seen: any[] = [];
    const wall = new api.DeviceWallProV12({ document: doc, storage, onMetaChange: (e: any) => seen.push(e) });
    wall.setDevices(DEVICES);
    wall.setAlias("dev-1", "Main Rig");
    wall.setNote("dev-1", "RTX workstation, do not reboot");
    wall.toggleFavorite("dev-1");
    wall.setGroupForDevice("dev-4", "Lab");
    assert.equal(wall.displayName("dev-1"), "Main Rig");
    assert.equal(wall.getMeta("dev-1").note, "RTX workstation, do not reboot");
    assert.ok(seen.length >= 4, "onMetaChange callback fired");

    const raw = storage.getItem(api.STORAGE_KEY);
    assert.ok(raw);
    const parsed = JSON.parse(raw!);
    assert.deepEqual([...parsed.favorites], ["dev-1"]);
    assert.equal(parsed.aliases["dev-1"], "Main Rig");
    assert.equal(parsed.groups["dev-4"], "Lab");

    const wall2 = new api.DeviceWallProV12({ storage });
    wall2.setDevices(DEVICES);
    assert.equal(wall2.isFavorite("dev-1"), true);
    assert.equal(wall2.displayName("dev-1"), "Main Rig");
    assert.equal(wall2.getMeta("dev-1").note, "RTX workstation, do not reboot");
    assert.ok(wall2.getGroups().includes("Lab"));
    wall2.setGroup("Lab");
    assert.deepEqual([...wall2.getVisibleDevices().map((d: any) => d.id)], ["dev-4"]);

    wall2.setAlias("dev-1", "");
    assert.equal(wall2.displayName("dev-1"), "Living Room PC");
  });
});

describe("DeviceWallProV12 live thumbnails, WOL, instant control, wall modes", () => {
  it("applies WS device.thumbnail push and REST thumbnail URL", () => {
    const { doc, container, api } = makeWallDom();
    const wall = new api.DeviceWallProV12({ document: doc, storage: makeStorage(), now: () => 4242 });
    const root = wall.mount(container);
    wall.setDevices(DEVICES);

    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const updated = wall.handleMessage({ type: "device.thumbnail", payload: { deviceId: "dev-1", thumbnail: dataUrl, rttMs: 21 } });
    assert.equal(updated.thumbnail, dataUrl);
    assert.equal(updated.rttMs, 21);
    assert.equal(updated.thumbnailUpdatedAt, 4242);
    const img = root.querySelector('[data-device-id="dev-1"] [data-role="thumbnail"]') as unknown as FakeElement;
    assert.equal(img.getAttribute("src"), dataUrl);

    wall.applyThumbnail("dev-2", "data:image/png;base64,AAAA");
    assert.equal(wall.getDevice("dev-2").thumbnail, "data:image/png;base64,AAAA");
    assert.equal(wall.thumbnailUrl("dev-2"), "/api/v1/devices/dev-2/thumbnail");

    wall.handleMessage({ type: "device.status", payload: { deviceId: "dev-3", online: true } });
    assert.equal(wall.getDevice("dev-3").online, true);
    wall.destroy();
  });

  it("triggers inline WOL via POST /wol and gates Instant Control to online devices", async () => {
    const calls: any[] = [];
    const fakeFetch = async (url: string, init: any) => { calls.push({ url, init }); return { ok: true, status: 202 }; };
    const { doc, api } = makeWallDom();
    let controlled: any = null;
    let woke: any = null;
    const wall = new api.DeviceWallProV12({
      document: doc, storage: makeStorage(), fetch: fakeFetch,
      onControl: (e: any) => { controlled = e; }, onWake: (r: any) => { woke = r; },
    });
    wall.setDevices(DEVICES);

    const res = await wall.wake("dev-3");
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/v1/devices/dev-3/wol");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(woke.deviceId, "dev-3");

    const denied = wall.instantControl("dev-3");
    assert.equal(denied.ok, false);
    assert.equal(denied.deviceId, "dev-3");
    assert.equal(denied.reason, "offline");
    assert.equal(controlled, null);
    const ok = wall.instantControl("dev-1");
    assert.equal(ok.ok, true);
    assert.equal((controlled as { deviceId: string } | null)?.deviceId, "dev-1");
  });

  it("supports 2x2 / 3x3 wall modes and pauses auto-refresh when tab hidden", () => {
    const { doc, container, api } = makeWallDom();
    let hidden = false;
    let refreshes = 0;
    const wall = new api.DeviceWallProV12({
      document: doc, storage: makeStorage(),
      isHidden: () => hidden,
      fetchThumbnail: (id: string) => `data:image/png;base64,thumb-${id}`,
      onThumbnailRefresh: () => { refreshes += 1; },
    });
    const root = wall.mount(container);
    wall.setDevices(DEVICES);
    wall.setGroup("all");

    wall.setWallMode("2x2");
    assert.equal(wall.getWallMode(), "2x2");
    assert.equal(root.getAttribute("data-wall-mode"), "2x2");
    assert.ok(root.querySelector(".yy12-wall-grid-2x2"));
    assert.equal(wall.getWallDevices().length, 3);

    wall.setWallMode("3x3");
    assert.ok(root.querySelector(".yy12-wall-grid-3x3"));
    assert.throws(() => wall.setWallMode("5x5"), /INVALID_WALL_MODE/);

    const t1 = wall.tickThumbnails();
    assert.equal(t1.ok, true);
    assert.equal(t1.refreshed, 3);
    assert.equal(refreshes, 1);
    assert.equal(wall.getDevice("dev-1").thumbnail, "data:image/png;base64,thumb-dev-1");

    hidden = true;
    const before = wall.getDevice("dev-1").thumbnail;
    const t2 = wall.tickThumbnails();
    assert.equal(t2.ok, false);
    assert.equal(t2.skipped, true);
    assert.equal(t2.reason, "hidden");
    assert.equal(refreshes, 1, "no refresh while hidden");
    assert.equal(wall.getState().pausedTicks, 1);
    assert.equal(wall.getDevice("dev-1").thumbnail, before);
    wall.destroy();
  });
});

describe("QuickAssistModalV12 code formatting & parsing", () => {
  it("formats 9-digit codes as XXX XXX XXX and parses pasted variants", () => {
    const api = loadVm(modalSrc, "YoYoQuickAssistModalV12");
    assert.equal(api.formatCode("123456789"), "123 456 789");
    assert.equal(api.formatCode("123 456 789"), "123 456 789");
    assert.equal(api.formatCode("123-456-789"), "123 456 789");
    assert.equal(api.formatCode("1234"), "123 4");
    assert.equal(api.formatCode("123456789999"), "123 456 789");
    assert.equal(api.normalizeCode("123 456 789"), "123456789");
    assert.equal(api.normalizeCode("123-456-789"), "123456789");
    assert.equal(api.parseCode(" 123456789 "), "123456789");
    assert.equal(api.normalizeCode("12345678"), null);
    assert.equal(api.normalizeCode("1234567890"), null);
    assert.equal(api.normalizeCode("abcdefghi"), null);
    assert.equal(api.isValidCode("987 654 321"), true);
    assert.equal(api.isValidCode("987 654 32"), false);
  });

  it("generates deterministic 9-digit codes from an injected RNG", () => {
    const api = loadVm(modalSrc, "YoYoQuickAssistModalV12");
    const seq = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
    let i = 0;
    const code = api.generateCode(() => seq[i++]);
    assert.equal(code, "123456789");
    assert.equal(api.formatCode(code), "123 456 789");
    assert.match(api.generateCode(), /^[1-9][0-9]{8}$/);
  });
});

describe("QuickAssistModalV12 host code TTL, copy & share", () => {
  it("generates a host code with live countdown fraction and expiry", () => {
    const { doc, container, api } = makeModalDom();
    let now = 1_000_000;
    const seq = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
    let i = 0;
    const modal = new api.QuickAssistModalV12({
      document: doc, now: () => now, codeTtlMs: 10_000,
      random: () => seq[i++ % seq.length],
      setInterval: () => 999, clearInterval: () => {},
    });
    const root = modal.mount(container);
    assert.equal(modal.getFormattedCode(), "123 456 789");
    assert.equal(root.querySelector('[data-role="host-code"]')!.textContent, "123 456 789");
    assert.equal(modal.getTtlFraction(now), 1);
    assert.equal(modal.getTtlRemainingMs(now), 10_000);

    now += 5_000;
    modal.tick();
    assert.equal(modal.getTtlFraction(now), 0.5);
    assert.equal(modal.getTtlRemainingMs(now), 5_000);
    assert.equal(modal.isExpired(now), false);

    now += 5_001;
    const t = modal.tick();
    assert.equal(t.expired, true);
    assert.equal(modal.isExpired(now), true);
    assert.equal(modal.getTtlFraction(now), 0);
    modal.destroy();
  });

  it("copies formatted code and builds a share link", async () => {
    const copied: string[] = [];
    const { doc, api } = makeModalDom();
    const modal = new api.QuickAssistModalV12({
      document: doc, shareBaseUrl: "https://yoyo.example/",
      clipboard: { writeText: async (t: string) => { copied.push(t); } },
      random: () => 0.5,
      setInterval: () => 1, clearInterval: () => {},
    });
    const host = modal.generateHostCode(0);
    assert.ok(host);
    assert.equal(await modal.copyCode(), true);
    assert.deepEqual(copied, [modal.getFormattedCode()]);
    assert.equal(modal.shareLink(), `https://yoyo.example/join?code=${host.code}`);
    assert.equal(await modal.copyShareLink(), true);
    assert.equal(copied[1], modal.shareLink());
    modal.destroy();
  });
});

describe("QuickAssistModalV12 guest tab", () => {
  it("auto-formats pasted 9-digit input and connects with the normalized code", () => {
    const { doc, container, api } = makeModalDom();
    const connected: any[] = [];
    const fetches: any[] = [];
    const modal = new api.QuickAssistModalV12({
      document: doc,
      onConnect: (p: any) => connected.push(p),
      fetch: async (url: string, init: any) => { fetches.push({ url, init }); return { ok: true }; },
      setInterval: () => 1, clearInterval: () => {},
    });
    const root = modal.mount(container);
    modal.setTab("guest");
    assert.equal(root.getAttribute("data-tab"), "guest");
    assert.throws(() => modal.setTab("bogus"));

    modal.setGuestCode("123456789");
    assert.equal(modal.getGuestCode(), "123456789");
    const guestEl = root.querySelector('[data-role="guest-code-input"]') as unknown as FakeElement;
    assert.equal(guestEl.value, "123 456 789");

    modal.setGuestCode("123-456-789");
    assert.equal(modal.getGuestCode(), "123456789");
    modal.setGuestCode("  987 654 321 ");
    assert.equal(modal.getGuestCode(), "987654321");
    assert.equal(modal.isGuestCodeComplete(), true);

    modal.setGuestCode("12345");
    assert.equal(modal.getGuestCode(), null);
    const bad = modal.connect();
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "invalid_code");
    assert.equal(bad.code, null);
    assert.equal(connected.length, 0);

    modal.setGuestCode("123 456 789");
    const res = modal.connect();
    assert.equal(res.ok, true);
    assert.equal(res.code, "123456789");
    assert.equal(res.formatted, "123 456 789");
    assert.equal(connected.length, 1);
    assert.equal(connected[0].code, "123456789");
    assert.equal(fetches.length, 1);
    assert.equal(fetches[0].url, "/api/v1/quick-assist/connect");
    assert.equal(fetches[0].init.method, "POST");
    assert.equal(JSON.parse(fetches[0].init.body).code, "123456789");
    modal.destroy();
  });
});

describe("QuickAssistModalV12 consent banner & emergency revoke", () => {
  it("defaults clipboard OFF even when the guest requests it; host can opt in", () => {
    const { doc, container, api } = makeModalDom();
    let accepted: any = null;
    const modal = new api.QuickAssistModalV12({
      document: doc, onAccept: (e: any) => { accepted = e; },
      setInterval: () => 1, clearInterval: () => {},
    });
    const root = modal.mount(container);
    modal.generateHostCode(1000);

    const defaults = api.defaultPermissions();
    assert.equal(defaults.viewOnly, true);
    assert.equal(defaults.allowClipboard, false);
    assert.equal(defaults.allowFileTransfer, false);
    assert.equal(modal.acceptGuest().ok, false, "no pending guest yet");

    modal.showIncomingGuest({
      guestId: "g-1", guestName: "Ada (guest)", ip: "203.0.113.7",
      permissions: { viewOnly: true, allowClipboard: true, allowFileTransfer: true },
    });
    const pending = modal.getPendingGuest();
    assert.equal(pending.guestName, "Ada (guest)");
    assert.equal(pending.ip, "203.0.113.7");
    assert.equal(pending.permissions.allowClipboard, false, "clipboard defaults OFF for safety");
    assert.equal(pending.permissions.allowFileTransfer, false);
    assert.equal(pending.permissions.viewOnly, true);

    const banner = root.querySelector('[data-role="consent-banner"]') as unknown as FakeElement;
    assert.equal(banner.getAttribute("hidden"), null);
    assert.match(banner.querySelector('[data-role="consent-guest-info"]')!.textContent, /Ada/);
    assert.match(banner.querySelector('[data-role="consent-guest-info"]')!.textContent, /203\.0\.113\.7/);
    assert.equal((banner.querySelector('[data-permission="allowClipboard"]') as unknown as FakeElement).checked, false);
    assert.equal((banner.querySelector('[data-permission="viewOnly"]') as unknown as FakeElement).checked, true);
    assert.equal((banner.querySelector('[data-permission="allowFileTransfer"]') as unknown as FakeElement).checked, false);

    modal.setPermission("allowClipboard", true);
    const res = modal.acceptGuest();
    assert.equal(res.ok, true);
    assert.equal(res.session.permissions.allowClipboard, true);
    assert.equal(res.session.guestName, "Ada (guest)");
    assert.equal(accepted.session.guestId, "g-1");
    assert.equal(modal.hasPendingGuest(), false);
    assert.equal(modal.getSession().revoked, false);
    modal.destroy();
  });

  it("decline clears the pending guest without a session", () => {
    const { doc, api } = makeModalDom();
    let declined: any = null;
    const modal = new api.QuickAssistModalV12({
      document: doc, onDecline: (e: any) => { declined = e; },
      setInterval: () => 1, clearInterval: () => {},
    });
    modal.showIncomingGuest({ guestName: "Bob", ip: "192.0.2.9" });
    const res = modal.declineGuest();
    assert.equal(res.ok, true);
    assert.equal(res.declined, true);
    assert.equal(declined.guest.guestName, "Bob");
    assert.equal(modal.getPendingGuest(), null);
    assert.equal(modal.getSession(), null);
  });

  it("emergency revoke kills the live session and invalidates the host code", () => {
    const { doc, container, api } = makeModalDom();
    let revokedInfo: any = null;
    const modal = new api.QuickAssistModalV12({
      document: doc, onRevoke: (e: any) => { revokedInfo = e; },
      setInterval: () => 1, clearInterval: () => {},
    });
    const root = modal.mount(container);
    modal.generateHostCode(0);
    assert.ok(modal.getFormattedCode());
    modal.showIncomingGuest({ guestId: "g-9", guestName: "Mallory", ip: "198.51.100.3" });
    modal.acceptGuest();

    const res = modal.emergencyRevoke();
    assert.equal(res.ok, true);
    assert.equal(res.revoked, true);
    assert.equal(res.hadSession, true);
    assert.equal(modal.getSession().revoked, true);
    assert.equal(modal.isRevoked(), true);
    assert.equal(modal.getFormattedCode(), null, "host code invalidated");
    assert.equal(revokedInfo.session.guestId, "g-9");

    modal.showIncomingGuest({ guestId: "g-10", guestName: "Late Guest", ip: "198.51.100.4" });
    assert.equal(modal.acceptGuest().ok, false);
    assert.equal(root.getAttribute("data-revoked"), "true");
    modal.destroy();
  });
});
