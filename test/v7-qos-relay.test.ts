import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Window } from "happy-dom";

const here = dirname(fileURLToPath(import.meta.url));
const scriptSrc = readFileSync(join(here, "..", "apps", "controller", "v7-qos-relay.js"), "utf8");
const sandbox: Record<string, unknown> = { window: {} };
sandbox.globalThis = sandbox;
vm.runInNewContext(scriptSrc, sandbox);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const YoYoQosRelay = (sandbox.window as any).YoYoQosRelay;

describe("v7 YoYoQosRelay (DelayReasonWindow + RelayNodeSelector + CustomQualityPanel)", () => {
  it("exposes canonical 6 delay reasons and 7 quality tiers", () => {
    assert.equal(YoYoQosRelay.DELAY_REASON_CODES.length, 6);
    assert.equal(YoYoQosRelay.QUALITY_TIERS.length, 7);
    assert.equal(YoYoQosRelay.normalizeDelayReason("encoder_slow"), "encoder_slow");
    assert.equal(YoYoQosRelay.normalizeDelayReason("nonexistent"), "healthy");
  });

  it("DelayReasonWindow updates severity, renders metrics, and triggers onOptimize", () => {
    const win = new Window();
    const doc = win.document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const optimized: string[] = [];
    const drw = new YoYoQosRelay.DelayReasonWindow({
      doc,
      containerEl: container,
      visible: true,
      hooks: { onOptimize: (r: string) => optimized.push(r) },
    });

    drw.update({ delayReason: "encoder_slow", rttMs: 32, encodeMs: 28, decodeMs: 5, lossRate: 0.01 });
    assert.equal(container.getAttribute("data-severity"), "error");
    assert.match(container.textContent ?? "", /被控端编码过载/);

    const btn = container.querySelector(".qos-window-action") as unknown as { click(): void };
    assert.ok(btn);
    btn.click();
    assert.deepEqual(optimized, ["encoder_slow"]);
  });

  it("DelayReasonWindow degrades safely without containerEl", () => {
    const drw = new YoYoQosRelay.DelayReasonWindow({});
    drw.update({ delayReason: "packet_loss", rttMs: 88, lossRate: 0.08 });
    assert.equal(drw.delayReason, "packet_loss");
  });

  it("RelayNodeSelector sorts nodes by health & score, handles selection & forced relay toggle", () => {
    const win = new Window();
    const doc = win.document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const picked: Array<[string, boolean]> = [];
    const sel = new YoYoQosRelay.RelayNodeSelector({
      doc,
      containerEl: container,
      hooks: { onSelectNode: (id: string, forced: boolean) => picked.push([id, forced]) },
    });

    const st = sel.setNodes([
      { id: "n-bad", region: "us-west", rttMs: 10, load: 0, healthy: false },
      { id: "n-slow", region: "cn-north", rttMs: 80, load: 2, healthy: true },
      { id: "n-best", region: "cn-east", rttMs: 15, load: 1, healthy: true },
    ]);

    assert.equal(st.selectedId, "n-best");
    const cards = container.querySelectorAll("[data-node-id]");
    assert.equal(cards.length, 3);
    assert.equal(cards[0].getAttribute("data-node-id"), "n-best");
    assert.equal(cards[2].getAttribute("data-node-id"), "n-bad");

    (cards[1] as unknown as { click(): void }).click();
    assert.equal(sel.selectedId, "n-slow");
    assert.deepEqual(picked[0], ["n-slow", false]);

    sel.setForcedRelay(true);
    assert.equal(sel.forcedRelay, true);
    assert.deepEqual(picked[1], ["n-slow", true]);
  });

  it("CustomQualityPanel clamps custom FPS/bitrate/scale up to 144fps and invokes hooks", () => {
    const win = new Window();
    const doc = win.document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const tiers: string[] = [];
    const applied: Array<{ fps: number; bitrateKbps: number; scale: number }> = [];
    const panel = new YoYoQosRelay.CustomQualityPanel({
      doc,
      containerEl: container,
      hooks: {
        onSelectTier: (t: string) => tiers.push(t),
        onApplyCustom: (p: { fps: number; bitrateKbps: number; scale: number }) => applied.push(p),
      },
    });

    assert.equal(panel.selectTier("master"), true);
    assert.equal(panel.selectTier("invalid_tier"), false);
    assert.deepEqual(tiers, ["master"]);

    const clamped = panel.applyCustom({ fps: 240, bitrateMbps: 80, scale: 0.1 });
    assert.deepEqual({ ...clamped }, { fps: 144, bitrateKbps: 50000, scale: 0.5 });
    assert.equal(applied.length, 1);
    assert.equal(panel.getState().tier, "custom");
  });
});
