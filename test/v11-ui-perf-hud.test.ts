/**
 * v11 Perf HUD Pro tests (apps/controller/v11-perf-hud-pro.js).
 *
 * Run via: TMPDIR=/tmp node --test test/v11-ui-perf-hud.test.ts
 *
 * Points:
 *  - UMD loads as a classic <script> (window.YoYoPerfHudProV11)
 *    under Node vm, via window.eval, and via CommonJS `module.exports`
 *    — with zero ESM syntax anywhere in the source.
 *  - 120-sample ring buffer roll-over (oldest overwritten, order
 *    preserved oldest -> newest).
 *  - Rolling p50/p95/p99 math (nearest-rank), empty/single inputs,
 *    plus YRP v11 `media.qos.stats` / `media.color.config` ingestion.
 *  - 5-stage waterfall proportions (capture/encode/network/decode/
 *    render, network = pacer + network), percentages sum to 100.
 *  - Health verdict engine: excellent/good/degraded/critical +
 *    bottleneck hints ("Encode bottleneck (14ms)", "Network jitter (28ms)",
 *    "Decode lag (22ms)", packet loss, PLI recovery).
 *  - Compact pill text (`12ms · 60 FPS · H.264 4:4:4 · Direct P2P`),
 *    capability badges, expanded-panel toggle via API, capsule click
 *    and Ctrl+Shift+O, draggable panel header.
 *  - DOM rendering and Canvas 2D draw calls (5-stage waterfall + dual
 *    live sparklines) against a mock 2D context; graceful no-op in
 *    headless/happy-dom environments lacking a 2D canvas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const UMD_PATH = new URL("../apps/controller/v11-perf-hud-pro.js", import.meta.url);
const scriptSrc = readFileSync(UMD_PATH, "utf8");

function loadViaVm(): AnyObj {
  const sandbox: Record<string, unknown> = { window: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scriptSrc, sandbox, { filename: "v11-perf-hud-pro.js" });
  return (sandbox.window as AnyObj).YoYoPerfHudProV11;
}

function loadViaCjs(): AnyObj {
  const mod: AnyObj = { exports: {} };
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", scriptSrc);
  wrapper(mod.exports, () => ({}), mod, "v11-perf-hud-pro.js", ".");
  return mod.exports;
}

function loadViaBareVm(): AnyObj {
  const sandbox: Record<string, unknown> = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scriptSrc, sandbox, { filename: "v11-perf-hud-pro.js" });
  return (sandbox as AnyObj).YoYoPerfHudProV11;
}

const VmApi: AnyObj = loadViaCjs();

/* ------------------------------------------------------------------ */
/* Realistic fake DOM (headless / happy-dom-style null 2D canvas)     */
/* ------------------------------------------------------------------ */

function matchesSelector(el: AnyObj, sel: string): boolean {
  if (!el || typeof el !== "object") return false;
  if (sel.startsWith(".")) {
    const cls = sel.slice(1);
    const list = String(el.className || "").split(/\s+/).filter(Boolean);
    return list.includes(cls);
  }
  if (sel.startsWith("#")) {
    return el.id === sel.slice(1);
  }
  const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
  if (attrMatch) {
    return el.getAttribute(attrMatch[1]) === attrMatch[2];
  }
  return String(el.tagName || "").toLowerCase() === sel.toLowerCase();
}

function makeEventTarget(): AnyObj {
  const listeners = new Map<string, AnyObj[]>();
  return {
    _listeners: listeners,
    addEventListener(type: string, fn: AnyObj) {
      const arr = listeners.get(type) || [];
      if (!arr.includes(fn)) arr.push(fn);
      listeners.set(type, arr);
    },
    removeEventListener(type: string, fn: AnyObj) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((f: AnyObj) => f !== fn));
    },
    dispatchEvent(ev: AnyObj): boolean {
      const arr = (listeners.get(ev.type) || []).slice();
      for (const fn of arr) fn.call(this, ev);
      if (ev.bubbles && this.parentNode && typeof this.parentNode.dispatchEvent === "function") {
        this.parentNode.dispatchEvent(ev);
      }
      return !ev.defaultPrevented;
    },
  };
}

function makeElement(tag: string, ownerDoc: AnyObj): AnyObj {
  let ownText = "";
  const base = makeEventTarget();
  const el: AnyObj = {
    ...base,
    tagName: String(tag).toUpperCase(),
    ownerDocument: ownerDoc,
    id: "",
    className: "",
    title: "",
    hidden: false,
    width: 0,
    height: 0,
    style: {} as Record<string, string>,
    attributes: {} as Record<string, string>,
    children: [] as AnyObj[],
    parentNode: null as AnyObj,
    setAttribute(k: string, v: string) {
      this.attributes[k] = String(v);
      if (k === "id") this.id = String(v);
      if (k === "class") this.className = String(v);
    },
    getAttribute(k: string): string | null {
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    },
    appendChild(child: AnyObj) {
      if (child.parentNode && typeof child.parentNode.removeChild === "function") {
        child.parentNode.removeChild(child);
      }
      this.children.push(child);
      child.parentNode = this;
      return child;
    },
    removeChild(child: AnyObj) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    getBoundingClientRect() {
      const left = Number.parseFloat(this.style.left || "0") || 0;
      const top = Number.parseFloat(this.style.top || "0") || 0;
      return { left, top, width: this.width || 580, height: this.height || 220, right: left + 580, bottom: top + 220 };
    },
    querySelector(sel: string): AnyObj {
      for (const child of this.children) {
        if (matchesSelector(child, sel)) return child;
        const found = child.querySelector ? child.querySelector(sel) : null;
        if (found) return found;
      }
      return null;
    },
    querySelectorAll(sel: string): AnyObj[] {
      const out: AnyObj[] = [];
      const walk = (node: AnyObj) => {
        for (const child of node.children || []) {
          if (matchesSelector(child, sel)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
  };

  Object.defineProperty(el, "textContent", {
    get(): string {
      if (el.children.length === 0) return ownText;
      return ownText + el.children.map((c: AnyObj) => c.textContent).join("");
    },
    set(v: unknown) {
      el.children.length = 0;
      ownText = v === null || v === undefined ? "" : String(v);
    },
    enumerable: true,
    configurable: true,
  });

  if (el.tagName === "CANVAS") {
    // Mirrors headless / happy-dom environments where 2D canvas is unavailable.
    el.getContext = (_kind: string) => null;
  }

  return el;
}

class FakeEvent {
  type: string;
  bubbles: boolean;
  defaultPrevented = false;
  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    Object.assign(this, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
}

function makeEnv() {
  const winBase = makeEventTarget();
  const docBase = makeEventTarget();
  const doc: AnyObj = {
    ...docBase,
    defaultView: null as AnyObj,
    body: null as AnyObj,
    createElement(tag: string) {
      return makeElement(tag, doc);
    },
    querySelector(sel: string) {
      return doc.body ? doc.body.querySelector(sel) : null;
    },
  };
  const win: AnyObj = {
    ...winBase,
    document: doc,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
  };
  doc.defaultView = win;
  doc.body = makeElement("body", doc);
  const container = doc.createElement("div");
  container.id = "v11-perf-host";
  doc.body.appendChild(container);
  return { win, doc, container };
}

function makeHud(hudOpts: Record<string, unknown> = {}): AnyObj {
  const { win, doc, container } = makeEnv();
  const hud: AnyObj = new VmApi.PerfHudProV11({ doc, win, containerEl: container, ...hudOpts });
  return { win, doc, container, hud };
}

function goodSample(extra: Record<string, unknown> = {}) {
  return {
    captureMs: 2, encodeMs: 3, pacerMs: 1, networkMs: 3, decodeMs: 2, renderMs: 1,
    totalMs: 12,
    captureFps: 60, encodeFps: 60, recvFps: 60, renderFps: 60,
    bitrateMbps: 8.1, lossPct: 0, fecRecoveredPct: 0, jitterMs: 2, pliRecoveryMs: 0,
    codec: "H.264", chroma: "4:4:4", bitDepth: 8, hdr: false, transport: "p2p_direct",
    ...extra,
  };
}

/** Mock 2D context recording every draw call. */
function makeMockCtx() {
  const calls: Array<{ method: string; args: unknown[]; fillStyle?: string; strokeStyle?: string }> = [];
  const ctx: AnyObj = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
  };
  for (const m of ["fillRect", "strokeRect", "clearRect", "fillText", "beginPath", "moveTo", "lineTo", "stroke", "fill"]) {
    ctx[m] = (...args: unknown[]) =>
      calls.push({ method: m, args, fillStyle: String(ctx.fillStyle), strokeStyle: String(ctx.strokeStyle) });
  }
  return { ctx, calls };
}

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

describe("module loading", () => {
  it("contains zero ESM syntax", () => {
    assert.doesNotMatch(scriptSrc, /^\s*import\s/m);
    assert.doesNotMatch(scriptSrc, /^\s*export\s*(\{|default|\*|const|function|class|var|let)/m);
    assert.doesNotMatch(scriptSrc, /\bimport\s*\(/);
  });

  it("loads via vm sandbox as window.YoYoPerfHudProV11", () => {
    const winApi = loadViaVm();
    assert.ok(winApi, "window global present");
    assert.equal(typeof winApi.PerfHudProV11, "function");
    assert.equal(winApi.CAPACITY, 120);
  });

  it("loads via bare globalThis vm without window", () => {
    const api = loadViaBareVm();
    assert.ok(api);
    assert.equal(typeof api.PerfHudProV11, "function");
  });

  it("loads via CommonJS-style module.exports wrapper", () => {
    const api = loadViaCjs();
    assert.ok(api);
    assert.equal(typeof api.PerfHudProV11, "function");
    assert.equal(api.RING_CAPACITY, 120);
  });

  it("exposes stage + verdict colour tables with distinct stage colours", () => {
    assert.equal(VmApi.STAGES.length, 5);
    assert.deepEqual(
      VmApi.STAGES.map((s: { key: string }) => s.key),
      ["capture", "encode", "network", "decode", "render"],
    );
    const colours = VmApi.STAGES.map((s: { color: string }) => s.color);
    assert.equal(new Set(colours).size, 5);
    for (const level of ["excellent", "good", "degraded", "critical"]) {
      assert.match(VmApi.VERDICT_COLORS[level], /^#/);
    }
    assert.notEqual(VmApi.VERDICT_COLORS.excellent, VmApi.VERDICT_COLORS.critical);
  });
});

describe("ring buffer (120 samples)", () => {
  it("starts empty and reports zero percentiles", () => {
    const { hud } = makeHud();
    assert.equal(hud.size(), 0);
    assert.equal(hud.getLatest(), null);
    assert.deepEqual(hud.getPercentiles("totalMs"), {
      p50: 0, p95: 0, p99: 0, avg: 0, min: 0, max: 0, count: 0,
    });
  });

  it("rolls over at 120 keeping the newest samples in order", () => {
    const { hud } = makeHud();
    for (let i = 1; i <= 150; i++) {
      hud.pushSample(goodSample({ totalMs: i, captureMs: i }));
    }
    assert.equal(hud.size(), 120);
    const samples = hud.getSamples();
    assert.equal(samples.length, 120);
    assert.equal(samples[0].totalMs, 31, "oldest surviving sample is #31");
    assert.equal(samples[samples.length - 1].totalMs, 150);
    assert.equal(hud.getLatest().totalMs, 150);
    for (let i = 1; i < samples.length; i++) {
      assert.equal(samples[i].totalMs, samples[i - 1].totalMs + 1);
    }
  });

  it("honours a smaller custom capacity", () => {
    const { hud } = makeHud({ capacity: 5 });
    for (let i = 1; i <= 8; i++) hud.pushSample(goodSample({ totalMs: i * 10 }));
    assert.equal(hud.size(), 5);
    assert.deepEqual(hud.getSamples().map((s: { totalMs: number }) => s.totalMs), [40, 50, 60, 70, 80]);
  });

  it("computes totalMs as the stage sum when omitted", () => {
    const { hud } = makeHud();
    const stored = hud.pushSample({
      captureMs: 2, encodeMs: 4, pacerMs: 1, networkMs: 3, decodeMs: 2, renderMs: 2,
    });
    assert.equal(stored.totalMs, 14);
  });

  it("ingests YRP v11 media.qos.stats + media.color.config messages", () => {
    const { hud } = makeHud();
    assert.equal(hud.handleMessage({
      v: 1,
      type: "media.color.config",
      codec: "h265",
      chroma: 444,
      bitDepthMinus8: 2,
      hdr: true,
    }), true);
    assert.equal(hud.handleMessage({
      v: 1,
      type: "media.qos.stats",
      stages: {
        capture: { avgMs: 2, p50Ms: 2, p90Ms: 3, p99Ms: 4 },
        encode: { avgMs: 4, p50Ms: 4, p90Ms: 5, p99Ms: 6 },
        pacer: { avgMs: 1, p50Ms: 1, p90Ms: 2, p99Ms: 2 },
        network: { avgMs: 3, p50Ms: 3, p90Ms: 4, p99Ms: 5 },
        decode: { avgMs: 2, p50Ms: 2, p90Ms: 3, p99Ms: 4 },
        render: { avgMs: 1, p50Ms: 1, p90Ms: 2, p99Ms: 2 },
      },
      fps: { capture: 60, encode: 60, recv: 60, render: 60 },
      fec: { recovered: 3, lost: 1 },
      transport: "p2p_direct",
      bitrateBps: 12_500_000,
      lossPct: 0.5,
      jitterMs: 2,
    }), true);
    const latest = hud.getLatest();
    assert.equal(latest.totalMs, 13);
    assert.equal(latest.bitrateMbps, 12.5);
    assert.equal(latest.fecRecoveredPct, 75);
    assert.equal(latest.codec, "H.265");
    assert.equal(latest.chroma, "4:4:4");
    assert.equal(latest.bitDepth, 10);
    assert.equal(latest.hdr, true);
  });

  it("ignores garbage input without throwing", () => {
    const { hud } = makeHud();
    assert.equal(hud.pushSample(null), null);
    assert.equal(hud.pushSample(undefined), null);
    assert.equal(hud.pushSample("nope"), null);
    assert.equal(hud.size(), 0);
    const s = hud.pushSample({ captureMs: -5, encodeMs: Number.NaN, totalMs: "x" });
    assert.equal(s.captureMs, 0);
    assert.equal(s.encodeMs, 0);
    assert.equal(hud.size(), 1);
  });

  it("stores a defensive copy (caller mutation does not corrupt history)", () => {
    const { hud } = makeHud();
    const input = goodSample({ totalMs: 20 });
    hud.pushSample(input);
    input.totalMs = 999;
    assert.equal(hud.getLatest().totalMs, 20);
  });

  it("clear() empties the buffer", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample());
    hud.pushSample(goodSample());
    hud.clear();
    assert.equal(hud.size(), 0);
    assert.equal(hud.getLatest(), null);
  });
});

describe("rolling percentiles p50/p95/p99", () => {
  it("nearest-rank math over 10 samples", () => {
    const { hud } = makeHud();
    for (const t of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) {
      hud.pushSample(goodSample({ totalMs: t }));
    }
    const p = hud.getPercentiles("totalMs");
    assert.equal(p.p50, 50);
    assert.equal(p.p95, 100);
    assert.equal(p.p99, 100);
    assert.equal(p.avg, 55);
    assert.equal(p.min, 10);
    assert.equal(p.max, 100);
    assert.equal(p.count, 10);
  });

  it("nearest-rank math over 1..100", () => {
    const { hud } = makeHud();
    for (let i = 1; i <= 100; i++) hud.pushSample(goodSample({ totalMs: i }));
    const p = hud.getPercentiles("totalMs");
    assert.equal(p.p50, 50);
    assert.equal(p.p95, 95);
    assert.equal(p.p99, 99);
  });

  it("single sample: every percentile equals the value", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({ totalMs: 42 }));
    const p = hud.getPercentiles("totalMs");
    assert.equal(p.p50, 42);
    assert.equal(p.p95, 42);
    assert.equal(p.p99, 42);
  });

  it("percentiles are per-field (renderFps tracked independently)", () => {
    const { hud } = makeHud();
    for (const fps of [30, 60, 60, 120]) hud.pushSample(goodSample({ renderFps: fps }));
    assert.equal(hud.getPercentile("renderFps", 50), 60);
    const stats = hud.getStats();
    assert.equal(stats.renderFps.count, 4);
    assert.equal(stats.captureFps.p50, 60);
    assert.equal(stats.totalMs.count, 4);
  });

  it("standalone percentile helper matches", () => {
    assert.equal(VmApi.percentile([], 95), 0);
    assert.equal(VmApi.percentile([5], 50), 5);
    assert.equal(VmApi.percentile([1, 2, 3, 4], 50), 2);
    assert.equal(VmApi.percentile([1, 2, 3, 4], 100), 4);
  });
});

describe("5-stage waterfall", () => {
  it("proportions track stage ms and sum to 100%", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({
      captureMs: 10, encodeMs: 20, pacerMs: 5, networkMs: 15, decodeMs: 10, renderMs: 5,
      totalMs: 65,
    }));
    const wf = hud.getWaterfall();
    assert.equal(wf.stages.length, 5);
    assert.equal(wf.sumMs, 65);
    const byKey = Object.fromEntries(wf.stages.map((s: { key: string }) => [s.key, s]));
    assert.equal(byKey.network.ms, 20);
    assert.equal(byKey.capture.ms, 10);
    assert.equal(byKey.encode.ms, 20);
    const approx = (a: number, b: number) => Math.abs(a - b) < 1e-9;
    assert.ok(approx(byKey.capture.pct, (10 / 65) * 100));
    assert.ok(approx(byKey.encode.pct, (20 / 65) * 100));
    assert.ok(approx(byKey.network.pct, (20 / 65) * 100));
    assert.ok(approx(byKey.decode.pct, (10 / 65) * 100));
    assert.ok(approx(byKey.render.pct, (5 / 65) * 100));
    const pctSum = wf.stages.reduce((acc: number, s: { pct: number }) => acc + s.pct, 0);
    assert.ok(Math.abs(pctSum - 100) < 1e-9, `pct sum ${pctSum}`);
    for (const s of wf.stages) {
      assert.equal(s.color, VmApi.STAGE_COLORS[s.key]);
    }
  });

  it("zero sample yields zeroed stages (no NaN/Infinity)", () => {
    const { hud } = makeHud();
    const wf = hud.getWaterfall();
    assert.equal(wf.sumMs, 0);
    for (const s of wf.stages) {
      assert.equal(s.ms, 0);
      assert.equal(s.pct, 0);
      assert.ok(Number.isFinite(s.pct));
    }
  });
});

describe("health verdict engine", () => {
  it("excellent: low latency, 60fps, no loss/jitter", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample());
    const v = hud.getVerdict();
    assert.equal(v.verdict, "excellent");
    assert.equal(v.level, "excellent");
    assert.equal(v.color, VmApi.VERDICT_COLORS.excellent);
    assert.match(v.hint, /healthy|No bottleneck/i);
  });

  it("good: moderate total latency + encode bottleneck (14ms)", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({
      captureMs: 3, encodeMs: 14, pacerMs: 2, networkMs: 6, decodeMs: 4, renderMs: 2,
      totalMs: 31, jitterMs: 4,
    }));
    const v = hud.getVerdict();
    assert.equal(v.verdict, "good");
    assert.equal(v.color, VmApi.VERDICT_COLORS.good);
    assert.equal(v.hint, "Encode bottleneck (14ms)");
  });

  it("degraded + encode bottleneck hint", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({
      captureMs: 3, encodeMs: 30, pacerMs: 2, networkMs: 5, decodeMs: 4, renderMs: 2,
      totalMs: 54, jitterMs: 3, renderFps: 50,
    }));
    const v = hud.getVerdict();
    assert.equal(v.verdict, "degraded");
    assert.equal(v.hint, "Encode bottleneck (30ms)");
    assert.equal(v.bottleneck, "Encode bottleneck (30ms)");
  });

  it("critical + network jitter hint wins over stage hints", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({
      captureMs: 4, encodeMs: 6, pacerMs: 8, networkMs: 22, decodeMs: 6, renderMs: 4,
      totalMs: 50, jitterMs: 28, lossPct: 1, renderFps: 30,
    }));
    const v = hud.getVerdict();
    assert.equal(v.verdict, "critical");
    assert.equal(v.hint, "Network jitter (28ms)");
    assert.equal(v.color, VmApi.VERDICT_COLORS.critical);
  });

  it("decode lag hint names the decode stage", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({
      captureMs: 2, encodeMs: 3, pacerMs: 1, networkMs: 4, decodeMs: 22, renderMs: 2,
      totalMs: 34, jitterMs: 2,
    }));
    const v = hud.getVerdict();
    assert.match(v.hint, /^Decode lag \(22ms\)$/);
  });

  it("critical on heavy packet loss with loss hint", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({ totalMs: 60, lossPct: 12, jitterMs: 3, renderFps: 40 }));
    const v = hud.getVerdict();
    assert.equal(v.verdict, "critical");
    assert.match(v.hint, /Packet loss \(12%\)/);
  });

  it("critical on low render FPS", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({ totalMs: 30, renderFps: 18, jitterMs: 2 }));
    const v = hud.getVerdict();
    assert.equal(v.verdict, "critical");
  });

  it("PLI recovery time surfaces as a hint", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({ pliRecoveryMs: 350, jitterMs: 2, lossPct: 0 }));
    const v = hud.getVerdict();
    assert.equal(v.verdict, "critical");
    assert.match(v.hint, /PLI recovery \(350ms\)/);
  });

  it("empty HUD verdict is well-formed", () => {
    const { hud } = makeHud();
    const v = hud.getVerdict();
    assert.ok(["excellent", "good", "degraded", "critical"].includes(v.verdict));
    assert.match(v.hint, /No samples yet/);
  });
});

describe("compact pill + capability badges", () => {
  it("pill text follows the exact compact format", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample());
    assert.equal(hud.getPillText(), "12ms · 60 FPS · H.264 4:4:4 · Direct P2P");
  });

  it("empty pill still renders a well-formed placeholder", () => {
    const { hud } = makeHud();
    assert.match(hud.getPillText(), /ms · .*FPS · H\.264 4:4:4 · Direct P2P/);
  });

  it("badges track codec/chroma/bitDepth/HDR/transport from samples", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({
      codec: "AV1", chroma: "4:2:0", bitDepth: 10, hdr: true, transport: "turn_relay",
    }));
    const b = hud.getBadges();
    assert.equal(b.codec, "AV1");
    assert.equal(b.chroma, "4:2:0");
    assert.equal(b.bitDepth, 10);
    assert.equal(b.hdr, true);
    assert.equal(b.transport, "turn_relay");
    assert.equal(b.transportLabel, "TURN Relay");
    assert.match(hud.getPillText(), /AV1 4:2:0 · TURN Relay$/);
  });

  it("codec aliases normalize (hevc -> H.265, ws_relay -> WS Relay)", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({ codec: "hevc", transport: "ws_relay", chroma: "420", bitDepth: 10 }));
    const b = hud.getBadges();
    assert.equal(b.codec, "H.265");
    assert.equal(b.transportLabel, "WS Relay");
    assert.equal(b.chroma, "4:2:0");
  });

  it("4-way FPS + bitrate/loss/FEC/jitter/PLI stored latest", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({
      captureFps: 60, encodeFps: 59, recvFps: 58, renderFps: 57,
      bitrateMbps: 12.5, lossPct: 1.5, fecRecoveredPct: 40, jitterMs: 6, pliRecoveryMs: 120,
    }));
    const latest = hud.getLatest();
    assert.equal(latest.captureFps, 60);
    assert.equal(latest.encodeFps, 59);
    assert.equal(latest.recvFps, 58);
    assert.equal(latest.renderFps, 57);
    assert.equal(latest.bitrateMbps, 12.5);
    assert.equal(latest.lossPct, 1.5);
    assert.equal(latest.fecRecoveredPct, 40);
    assert.equal(latest.jitterMs, 6);
    assert.equal(latest.pliRecoveryMs, 120);
  });
});

describe("DOM rendering + expanded toggle", () => {
  it("mounts pill + panel + canvas into the container", () => {
    const { container, hud } = makeHud();
    assert.ok(container.querySelector('[data-testid="yoyo-perf-pill"]'), "pill mounted");
    assert.ok(container.querySelector('[data-testid="yoyo-perf-panel"]'), "panel mounted");
    assert.ok(container.querySelector('[data-testid="yoyo-perf-canvas"]'), "canvas mounted");
    assert.equal(hud.isExpanded(), false);
    const panel = container.querySelector('[data-testid="yoyo-perf-panel"]');
    assert.equal(panel.hidden, true);
  });

  it("updates pill, verdict, badges and stats text on pushSample", () => {
    const { hud, container } = makeHud();
    hud.pushSample(goodSample({ totalMs: 12 }));
    const pillText = container.querySelector(".yoyo-perf-pill-text");
    assert.ok(pillText);
    assert.equal(pillText.textContent, "12ms · 60 FPS · H.264 4:4:4 · Direct P2P");
    const root = container.querySelector('[data-testid="yoyo-perf-hud-pro-v11"]');
    assert.equal(root.getAttribute("data-verdict"), "excellent");
    const badges = container.querySelector('[data-testid="yoyo-perf-badges"]');
    assert.match(badges.textContent, /H\.264/);
    assert.match(badges.textContent, /4:4:4/);
    assert.match(badges.textContent, /Direct P2P/);
    const stats = container.querySelector('[data-testid="yoyo-perf-stats"]');
    assert.match(stats.textContent, /p50 12ms/);
    assert.match(stats.textContent, /Render 60 FPS/);
    assert.match(stats.textContent, /Bitrate 8\.1 Mbps/);
    const stages = container.querySelector('[data-testid="yoyo-perf-stages"]');
    assert.match(stages.textContent, /Encode 3ms/);
    const verdictEl = container.querySelector('[data-testid="yoyo-perf-verdict"]');
    assert.match(verdictEl.textContent, /Excellent/);
  });

  it("toggleExpanded flips panel visibility (API)", () => {
    const { hud, container } = makeHud();
    hud.pushSample(goodSample());
    assert.equal(hud.toggleExpanded(), true);
    assert.equal(hud.isExpanded(), true);
    const panel = container.querySelector('[data-testid="yoyo-perf-panel"]');
    assert.equal(panel.hidden, false);
    assert.equal(panel.style.display, "block");
    assert.equal(hud.toggleExpanded(), false);
    assert.equal(panel.hidden, true);
    hud.setExpanded(true);
    assert.equal(hud.isExpanded(), true);
    hud.setExpanded(false);
    assert.equal(hud.isExpanded(), false);
  });

  it("capsule pill click toggles the panel", () => {
    const { hud, container, win } = makeHud();
    const pill = container.querySelector('[data-testid="yoyo-perf-pill"]');
    pill.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    assert.equal(hud.isExpanded(), true);
    pill.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    assert.equal(hud.isExpanded(), false);
  });

  it("Ctrl+Shift+O toggles, plain O does not", () => {
    const { hud, win } = makeHud();
    const fire = (init: Record<string, unknown>) =>
      win.dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, ...init }));
    fire({ key: "o" });
    assert.equal(hud.isExpanded(), false, "no modifier: no toggle");
    fire({ key: "o", ctrlKey: true });
    assert.equal(hud.isExpanded(), false, "ctrl only: no toggle");
    fire({ key: "O", ctrlKey: true, shiftKey: true });
    assert.equal(hud.isExpanded(), true, "ctrl+shift+O expands");
    fire({ key: "O", ctrlKey: true, shiftKey: true });
    assert.equal(hud.isExpanded(), false, "second chord collapses");
  });

  it("handleKeyDown direct API requires ctrl+shift", () => {
    const { hud } = makeHud();
    assert.equal(hud.handleKeyDown({ key: "o", ctrlKey: true, shiftKey: true, preventDefault() {} }), true);
    assert.equal(hud.isExpanded(), true);
    assert.equal(hud.handleKeyDown({ key: "x", ctrlKey: true, shiftKey: true, preventDefault() {} }), false);
  });

  it("panel header drag moves the panel", () => {
    const { hud, container, doc, win } = makeHud();
    hud.setExpanded(true);
    const header = container.querySelector('[data-testid="yoyo-perf-header"]');
    const panel = container.querySelector('[data-testid="yoyo-perf-panel"]');
    header.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true, clientX: 100, clientY: 80 }));
    doc.dispatchEvent(new win.MouseEvent("pointermove", { bubbles: true, clientX: 180, clientY: 140 }));
    win.dispatchEvent(new win.MouseEvent("pointermove", { bubbles: true, clientX: 180, clientY: 140 }));
    assert.equal(panel.style.left, "80px");
    assert.equal(panel.style.top, "60px");
    doc.dispatchEvent(new win.MouseEvent("pointerup", { bubbles: true }));
    doc.dispatchEvent(new win.MouseEvent("pointermove", { bubbles: true, clientX: 300, clientY: 300 }));
    assert.equal(panel.style.left, "80px");
  });

  it("works without a DOM (state-only mode)", () => {
    const hud: AnyObj = new VmApi.PerfHudProV11({});
    hud.pushSample(goodSample());
    assert.equal(hud.size(), 1);
    assert.equal(hud.getVerdict().verdict, "excellent");
    assert.equal(hud.toggleExpanded(), true);
    assert.equal(hud.getRootEl(), null);
  });

  it("destroy() detaches the root and stops sampling", () => {
    const { hud, container } = makeHud();
    hud.pushSample(goodSample());
    hud.destroy();
    assert.equal(container.querySelector('[data-testid="yoyo-perf-hud-pro-v11"]'), null);
    assert.equal(hud.pushSample(goodSample()), null);
  });
});

describe("canvas renderer", () => {
  it("draws waterfall segments + dual live sparklines into a mock 2D context", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({
      captureMs: 10, encodeMs: 20, pacerMs: 5, networkMs: 15, decodeMs: 10, renderMs: 5, totalMs: 65,
    }));
    hud.pushSample(goodSample({ totalMs: 40, renderFps: 55, bitrateMbps: 9 }));
    const { ctx, calls } = makeMockCtx();
    const canvas = { width: 560, height: 220, getContext: () => ctx };
    assert.equal(hud.renderGraph(canvas), true);

    const fillRects = calls.filter((c) => c.method === "fillRect");
    assert.ok(fillRects.length >= 6, `expected >=6 fillRect, got ${fillRects.length}`);
    const segColours = fillRects.slice(1, 6).map((c) => c.fillStyle);
    assert.deepEqual(segColours, VmApi.STAGES.map((s: { color: string }) => s.color));

    const texts = calls.filter((c) => c.method === "fillText").map((c) => String(c.args[0]));
    assert.ok(texts.some((t) => /Capture \d+ms/.test(t)), texts.join(" | "));
    assert.ok(texts.some((t) => /Encode \d+ms/.test(t)), texts.join(" | "));
    assert.ok(texts.some((t) => /Network \d+ms/.test(t)), texts.join(" | "));
    assert.ok(texts.some((t) => /Decode \d+ms/.test(t)), texts.join(" | "));
    assert.ok(texts.some((t) => /Render \d+ms/.test(t)), texts.join(" | "));
    assert.ok(texts.some((t) => /Total latency/.test(t)));
    assert.ok(texts.some((t) => /FPS \/ bitrate/.test(t)));
    assert.ok(texts.some((t) => /p95/.test(t)), "percentile label drawn");

    assert.ok(calls.some((c) => c.method === "beginPath"));
    assert.ok(calls.some((c) => c.method === "moveTo"));
    assert.ok(calls.filter((c) => c.method === "lineTo").length >= 3, "sparkline segments");
    assert.ok(calls.filter((c) => c.method === "stroke").length >= 3, "latency + fps + bitrate strokes");
  });

  it("waterfall segment widths are proportional to stage ms", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample({
      captureMs: 10, encodeMs: 20, pacerMs: 5, networkMs: 15, decodeMs: 10, renderMs: 5, totalMs: 65,
    }));
    const { ctx, calls } = makeMockCtx();
    const canvas = { width: 560, height: 220, getContext: () => ctx };
    hud.renderGraph(canvas);
    const segs = calls.filter((c) => c.method === "fillRect").slice(1, 6);
    const widths = segs.map((c) => Number(c.args[2]));
    assert.ok(Math.abs(widths[1] - 2 * widths[0]) < 1e-6, `widths ${widths}`);
    assert.ok(Math.abs(widths[2] - widths[1]) < 1e-6);
    assert.ok(Math.abs(widths[4] - widths[0] / 2) < 1e-6);
  });

  it("graceful no-op when canvas has no 2D context (headless / happy-dom)", () => {
    const { hud, container } = makeHud();
    hud.pushSample(goodSample());
    const headlessCanvas = container.querySelector('[data-testid="yoyo-perf-canvas"]');
    assert.ok(headlessCanvas);
    assert.equal(hud.renderGraph(headlessCanvas), false);
    assert.equal(hud.renderGraph(null), false);
    assert.equal(hud.renderGraph(undefined), false);
    assert.equal(hud.renderGraph({}), false);
    assert.equal(hud.renderGraph({ getContext: () => null }), false);
    assert.equal(hud.renderGraph({ getContext: () => { throw new Error("no 2d"); } }), false);
  });

  it("renders an empty-state graph against a mock context", () => {
    const { hud } = makeHud();
    const { ctx, calls } = makeMockCtx();
    const canvas = { width: 560, height: 220, getContext: () => ctx };
    assert.equal(hud.renderGraph(canvas), true);
    const texts = calls.filter((c) => c.method === "fillText").map((c) => String(c.args[0]));
    assert.ok(texts.some((t) => /No samples yet/.test(t)));
  });

  it("expanded DOM panel draws through its real canvas without throwing", () => {
    const { hud } = makeHud();
    hud.pushSample(goodSample());
    hud.setExpanded(true);
    assert.equal(hud.isExpanded(), true);
  });
});
