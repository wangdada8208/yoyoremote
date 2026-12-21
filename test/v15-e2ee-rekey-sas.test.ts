/**
 * YoYoRemote v15 — Real E2EE Epoch Key Rotation (HKDF-SHA256) & SAS Fingerprint
 *
 * Verifies byte-for-byte interoperability between:
 *   - Node agent `E2eeSession` (`packages/agent/src/e2ee.ts`)
 *   - Browser WebCrypto `E2eeSession` (`apps/controller/decoder.js`)
 *
 * Covers:
 *   1. Initial ECDH P-256 handshake & epoch-0 AES-256-GCM frame wrap/unwrap
 *   2. SAS verification fingerprint (`code` + 4-group `hex`) equality across Node <-> WebCrypto
 *   3. Multi-epoch HKDF-SHA256 rekeying (epoch 0 -> 1 -> 2 -> 3) & confirmTagHex equality
 *   4. 1-epoch grace window (`prevKey`) for in-flight frames during rotation & eviction at epoch N-2
 *   5. Rejection of stale / non-monotonic epochs on both endpoints
 *   6. Agent & controller wiring (`packages/agent/src/index.ts`, `apps/controller/app.js`, `apps/controller/v8-pro-controls.js`)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import vm from "node:vm";
import { Window } from "happy-dom";

import { E2eeSession as AgentE2eeSession } from "../packages/agent/src/e2ee.ts";
import {
  decodeMediaFrame,
  encodeMediaFrame,
  FrameType,
} from "@yoyoremote/protocol";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

type BrowserE2eeSession = {
  ready: boolean;
  epoch: number;
  publicKeyBase64: string | null;
  peerPublicKeyBase64: string | null;
  init(): Promise<{ pubKey: string; sessionId: string } | null>;
  onAck(ack: { pubKey: string; sessionId?: string }): Promise<boolean>;
  rekey(epoch: number, saltHex: string, hkdfInfo?: string): Promise<{ epoch: number; confirmTagHex: string }>;
  computeSasFingerprint(): Promise<{ code: string; hex: string } | null>;
  unwrap(payload: Uint8Array): Promise<Uint8Array | null>;
};

function loadBrowserDecoder(): {
  E2eeSession: new () => BrowserE2eeSession;
  cryptoAvailable: boolean;
} {
  const code = readFileSync(resolve(ROOT, "apps/controller/decoder.js"), "utf8");
  const sandbox: Record<string, unknown> = {
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Promise,
    console,
    performance,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "apps/controller/decoder.js" });
  return sandbox.YoYoDecoder as {
    E2eeSession: new () => BrowserE2eeSession;
    cryptoAvailable: boolean;
  };
}

const YoYoDecoder = loadBrowserDecoder();

async function establishPair(roomId = "room-v15-e2ee") {
  const browser = new YoYoDecoder.E2eeSession();
  const hello = await browser.init();
  assert.ok(hello && hello.pubKey, "browser E2eeSession.init() must return SPKI pubKey");
  const agent = AgentE2eeSession.fromHello(roomId, hello.sessionId, hello.pubKey);
  const ok = await browser.onAck({ pubKey: agent.publicKeyBase64, sessionId: hello.sessionId });
  assert.equal(ok, true, "browser E2eeSession.onAck() must succeed");
  assert.equal(browser.ready, true);
  assert.equal(agent.epoch, 0);
  assert.equal(browser.epoch, 0);
  return { agent, browser, roomId };
}

function makeInnerFrame(roomId: string, seq: number, text: string): Buffer {
  return encodeMediaFrame({
    type: FrameType.VIDEO_JPEG,
    payload: Buffer.from(text, "utf8"),
    seq,
    timestampMs: 1_700_000_000_000 + seq * 16,
    roomId,
    width: 1280,
    height: 720,
    keyframe: seq % 10 === 0,
  });
}

describe("v15 E2EE HKDF-SHA256 epoch key rotation & SAS fingerprint (Node <-> WebCrypto)", () => {
  it("completes initial ECDH handshake and decrypts epoch-0 frames across Node <-> WebCrypto", async () => {
    assert.equal(YoYoDecoder.cryptoAvailable, true, "Node 22 global crypto.subtle must be available");
    const { agent, browser, roomId } = await establishPair("room-epoch0");

    const inner = makeInnerFrame(roomId, 1, "epoch-0-frame-payload");
    const wrapped = agent.wrapYrmFrame(inner, {
      seq: 1,
      timestampMs: 1000,
      width: 1280,
      height: 720,
      keyframe: true,
    });
    const outer = decodeMediaFrame(wrapped);
    assert.ok(outer && outer.type === FrameType.E2EE_WRAPPED);

    const decrypted = await browser.unwrap(outer.payload);
    assert.ok(decrypted, "browser must decrypt agent epoch-0 frame");
    assert.deepEqual(Buffer.from(decrypted), inner);
  });

  it("computes byte-for-byte identical SAS safety code and hex fingerprint on agent and browser", async () => {
    const pairA = await establishPair("room-sas-a");
    const pairB = await establishPair("room-sas-b");

    const agentSasA = pairA.agent.computeSasFingerprint();
    const browserSasA = await pairA.browser.computeSasFingerprint();
    assert.ok(browserSasA, "browser SAS must not be null when ready");
    assert.match(agentSasA.code, /^\d{6}$/, "SAS code must be 6 numeric digits");
    assert.match(agentSasA.hex, /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/, "SAS hex must be 4 groups of 4 hex chars");
    assert.equal(browserSasA.code, agentSasA.code, "agent and browser SAS code must match byte-for-byte");
    assert.equal(browserSasA.hex, agentSasA.hex, "agent and browser SAS hex must match byte-for-byte");

    const agentSasB = pairB.agent.computeSasFingerprint();
    const browserSasB = await pairB.browser.computeSasFingerprint();
    assert.ok(browserSasB);
    assert.equal(browserSasB.code, agentSasB.code);
    assert.equal(browserSasB.hex, agentSasB.hex);
    assert.notEqual(agentSasA.hex, agentSasB.hex, "distinct ECDH sessions must produce distinct SAS fingerprints");

    // SAS fingerprint remains stable across epoch rekeys (bound to session ECDH secret & pubkeys)
    const salt1 = randomBytes(16).toString("hex");
    pairA.agent.rekey(1, salt1, "yoyoremote-e2ee-v8-epoch-1");
    await pairA.browser.rekey(1, salt1, "yoyoremote-e2ee-v8-epoch-1");
    assert.deepEqual(pairA.agent.computeSasFingerprint(), agentSasA);
    const browserSasAfter = await pairA.browser.computeSasFingerprint();
    assert.ok(browserSasAfter);
    assert.equal(browserSasAfter.code, browserSasA.code);
    assert.equal(browserSasAfter.hex, browserSasA.hex);
  });

  it("ratchets traffic keys deterministically across multiple epochs with matching confirmTagHex", async () => {
    const { agent, browser, roomId } = await establishPair("room-multi-epoch");

    const epochs = [
      { epoch: 1, saltHex: randomBytes(16).toString("hex"), hkdfInfo: "yoyoremote-e2ee-v8-epoch-1" },
      { epoch: 2, saltHex: randomBytes(32).toString("hex"), hkdfInfo: undefined },
      { epoch: 3, saltHex: "deadbeef0102030405060708090a0b0c", hkdfInfo: "custom-rekey-info" },
    ];

    for (const step of epochs) {
      const aRes = agent.rekey(step.epoch, step.saltHex, step.hkdfInfo);
      const bRes = await browser.rekey(step.epoch, step.saltHex, step.hkdfInfo);

      assert.equal(aRes.epoch, step.epoch);
      assert.equal(bRes.epoch, step.epoch);
      assert.equal(agent.epoch, step.epoch);
      assert.equal(browser.epoch, step.epoch);
      assert.match(aRes.confirmTagHex, /^[0-9a-f]{32}$/);
      assert.equal(bRes.confirmTagHex, aRes.confirmTagHex, `confirmTagHex must match at epoch ${step.epoch}`);

      const inner = makeInnerFrame(roomId, step.epoch * 10, `payload-at-epoch-${step.epoch}`);
      const wrapped = agent.wrapYrmFrame(inner, {
        seq: step.epoch * 10,
        timestampMs: 2000 + step.epoch * 100,
        width: 1280,
        height: 720,
        keyframe: true,
      });
      const outer = decodeMediaFrame(wrapped);
      assert.ok(outer);
      const plain = await browser.unwrap(outer.payload);
      assert.ok(plain, `browser must decrypt frame at epoch ${step.epoch}`);
      assert.deepEqual(Buffer.from(plain), inner);
    }
  });

  it("supports 1-epoch grace decryption (prevKey) for in-flight frames and rejects epoch N-2", async () => {
    const { agent, browser, roomId } = await establishPair("room-grace");

    // Encrypt frame under epoch 0 before rotation
    const innerE0 = makeInnerFrame(roomId, 1, "in-flight-epoch-0");
    const wrappedE0 = agent.wrapYrmFrame(innerE0, { seq: 1, timestampMs: 100, width: 640, height: 360 });
    const outerE0 = decodeMediaFrame(wrappedE0)!;

    // Rotate both sides to epoch 1
    const salt1 = randomBytes(16).toString("hex");
    agent.rekey(1, salt1, "grace-test");
    await browser.rekey(1, salt1, "grace-test");

    // In-flight epoch-0 frame still decrypts cleanly via prevKey on both browser and agent
    const plainE0Browser = await browser.unwrap(outerE0.payload);
    assert.ok(plainE0Browser, "browser must decrypt in-flight epoch-0 frame via prevKey");
    assert.deepEqual(Buffer.from(plainE0Browser), innerE0);

    const plainE0Agent = agent.unwrapPayload(outerE0.payload);
    assert.ok(plainE0Agent, "agent must decrypt in-flight epoch-0 frame via prevKey");
    assert.deepEqual(plainE0Agent, innerE0);

    // Encrypt frame under epoch 1
    const innerE1 = makeInnerFrame(roomId, 2, "in-flight-epoch-1");
    const wrappedE1 = agent.wrapYrmFrame(innerE1, { seq: 2, timestampMs: 200, width: 640, height: 360 });
    const outerE1 = decodeMediaFrame(wrappedE1)!;

    // Rotate both sides to epoch 2 (evicts epoch 0 from prevKey; epoch 1 becomes prevKey)
    const salt2 = randomBytes(16).toString("hex");
    agent.rekey(2, salt2, "grace-test");
    await browser.rekey(2, salt2, "grace-test");

    // Epoch-1 frame decrypts via prevKey
    const plainE1Browser = await browser.unwrap(outerE1.payload);
    assert.ok(plainE1Browser, "browser must decrypt in-flight epoch-1 frame via prevKey");
    assert.deepEqual(Buffer.from(plainE1Browser), innerE1);

    const plainE1Agent = agent.unwrapPayload(outerE1.payload);
    assert.ok(plainE1Agent, "agent must decrypt in-flight epoch-1 frame via prevKey");
    assert.deepEqual(plainE1Agent, innerE1);

    // Epoch-0 frame (2 epochs behind) is now rejected on both sides
    assert.equal(await browser.unwrap(outerE0.payload), null, "epoch-0 frame must fail after rotating to epoch 2");
    assert.equal(agent.unwrapPayload(outerE0.payload), null, "agent must reject epoch-0 frame after rotating to epoch 2");
  });

  it("rejects stale or non-monotonic epochs on both agent and browser", async () => {
    const { agent, browser } = await establishPair("room-stale");
    const salt1 = randomBytes(16).toString("hex");

    assert.throws(() => agent.rekey(0, salt1), /stale epoch/);
    assert.throws(() => agent.rekey(-1, salt1), /stale epoch/);
    await assert.rejects(() => browser.rekey(0, salt1), /stale epoch/);
    await assert.rejects(() => browser.rekey(-1, salt1), /stale epoch/);

    agent.rekey(2, salt1);
    await browser.rekey(2, salt1);

    assert.throws(() => agent.rekey(2, salt1), /stale epoch/);
    assert.throws(() => agent.rekey(1, salt1), /stale epoch/);
    await assert.rejects(() => browser.rekey(2, salt1), /stale epoch/);
    await assert.rejects(() => browser.rekey(1, salt1), /stale epoch/);
  });

  it("wires real rekeying and SAS display in agent index.ts, controller app.js, and SecurityPanel", async () => {
    const agentSrc = readFileSync(resolve(ROOT, "packages/agent/src/index.ts"), "utf8");
    const rekeyFnStart = agentSrc.indexOf("function handleV8E2eeRekey(");
    assert.ok(rekeyFnStart !== -1, "handleV8E2eeRekey must exist in packages/agent/src/index.ts");
    const rekeyFnBody = agentSrc.slice(rekeyFnStart, rekeyFnStart + 1800);
    assert.ok(rekeyFnBody.includes("e2ee.rekey(epoch, saltHex, msg.hkdfInfo)"), "agent must call e2ee.rekey() when active");
    assert.ok(rekeyFnBody.includes("res.confirmTagHex"), "agent must return confirmTagHex in e2ee.rekey.ack");
    assert.ok(
      rekeyFnBody.includes('requestActiveEncoderKeyframe("e2ee.rekey")'),
      "agent must force a keyframe after rekeying",
    );

    const appSrc = readFileSync(resolve(ROOT, "apps/controller/app.js"), "utf8");
    const rekeyCaseIdx = appSrc.indexOf('case "e2ee.rekey":');
    assert.ok(rekeyCaseIdx !== -1);
    const rekeyCaseSnippet = appSrc.slice(rekeyCaseIdx, rekeyCaseIdx + 400);
    assert.ok(!rekeyCaseSnippet.includes("state.e2ee = null"), "controller must not null state.e2ee on e2ee.rekey");
    assert.ok(!rekeyCaseSnippet.includes("els.badgeE2ee.hidden = true"), "controller must not hide badgeE2ee on e2ee.rekey");
    assert.ok(appSrc.includes("targetE2ee.rekey("), "controller must call state.e2ee.rekey()");
    assert.ok(appSrc.includes("computeSasFingerprint"), "controller must compute and display SAS fingerprint");

    // Verify SecurityPanel renders SAS safety code in DOM
    const { SecurityPanel } = await import("../apps/controller/v8-pro-controls.js");
    const win = new Window();
    const doc = win.document as unknown as Document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const panel = new SecurityPanel({ doc, containerEl: container, roomId: "room-sas-ui", send: () => {} });

    const { agent, browser } = await establishPair("room-sas-ui");
    const sas = await browser.computeSasFingerprint();
    assert.ok(sas);
    const agentSas = agent.computeSasFingerprint();
    assert.equal(sas.code, agentSas.code);
    assert.equal(sas.hex, agentSas.hex);

    panel.setSasFingerprint(sas);
    const sasEl = container.querySelector("[data-e2ee-sas]") as HTMLElement | null;
    assert.ok(sasEl, "SecurityPanel must render [data-e2ee-sas] element");
    assert.equal(sasEl.getAttribute("data-sas-code"), sas.code);
    assert.equal(sasEl.getAttribute("data-sas-hex"), sas.hex);
    assert.ok(sasEl.textContent?.includes(sas.code), "SecurityPanel SAS element must display 6-digit safety code");
    assert.ok(sasEl.textContent?.includes(sas.hex), "SecurityPanel SAS element must display hex fingerprint");
    await win.happyDOM.close();
  });
});
