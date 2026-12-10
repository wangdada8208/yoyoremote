/**
 * YoYoRemote v8 — Plugin SDK + Hardened Bridge tests.
 *
 * Covers:
 *  - PluginHost lifecycle: manifest-verified registration, enable/disable/
 *    unload, duplicate rejection, runtime re-enable.
 *  - Permission sandboxing: every gated context call and lifecycle hook
 *    denied without the matching permission; granted with it.
 *  - Fault isolation: a crashing plugin hook never crashes the host, is
 *    counted, reported, and quarantined after `maxHookErrors`.
 *  - PluginManifestVerifier: schema errors, SHA-256 digest (timing-safe)
 *    match/mismatch, Ed25519 sign+verify, HMAC sign+verify, fail-closed
 *    behaviour when no trusted key/secret is configured.
 *  - YoYoBridge (`apps/controller/v8-bridge.js`): "*" targetOrigin refused,
 *    mismatched-origin inbound messages rejected, CSPRNG request ids
 *    (no `Math.random`), capability allowlist, typed RPC roundtrip,
 *    handler errors propagated, timeout cleanup (+ late response ignored),
 *    push handling, and clean `destroy()`.
 *
 * Run via: node --test test/v8-plugin-sdk.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import vm from "node:vm";

import {
  PluginHost,
  PluginManifestVerifier,
  PluginPermissionError,
  PLUGIN_PERMISSIONS,
  sha256Hex,
  signManifestEd25519,
  signManifestHmac,
  verifyPluginManifest,
  type PluginManifest,
  type YoYoPluginModule,
} from "../packages/agent/src/v8-plugin-sdk.ts";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const bridgeSrc = fs.readFileSync(
  path.join(here, "..", "apps", "controller", "v8-bridge.js"),
  "utf8",
);
const sdkSrc = fs.readFileSync(
  path.join(here, "..", "packages", "agent", "src", "v8-plugin-sdk.ts"),
  "utf8",
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: "com.yoyo.test-plugin",
    version: "1.2.3",
    permissions: ["session:read", "command:register"],
    sha256: sha256Hex("plugin-payload-v1"),
    name: "Test Plugin",
    ...overrides,
  };
}

// Minimal paired fake windows with real postMessage semantics: posting to a
// window delivers to that window's listeners with the sender's origin.
function fakeWindow() {
  const listeners = new Set<(event: unknown) => void>();
  const win = {
    _listeners: listeners,
    _dispatch(data: unknown, origin: string) {
      for (const fn of [...listeners]) fn({ data, origin });
    },
    addEventListener(type: string, fn: (event: unknown) => void) {
      if (type === "message") listeners.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      if (type === "message") listeners.delete(fn);
    },
    postMessage(_message: unknown, _origin: string) {
      /* replaced by pair wiring */
    },
  };
  return win;
}

type FakeWindow = ReturnType<typeof fakeWindow>;

function pairWindows(): { appWin: FakeWindow; hostWin: FakeWindow } {
  const appWin = fakeWindow();
  const hostWin = fakeWindow();
  hostWin.postMessage = (message: unknown) =>
    hostWin._dispatch(message, "https://app.example");
  appWin.postMessage = (message: unknown) =>
    appWin._dispatch(message, "https://host.example");
  return { appWin, hostWin };
}

function loadBridgeApi() {
  const sandbox: Record<string, unknown> = {
    window: {},
    console,
    URL,
    crypto: (crypto as unknown as { webcrypto: unknown }).webcrypto,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bridgeSrc, sandbox, { filename: "v8-bridge.js" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox.window as any).YoYoBridge as any;
}

function makeBridgePair(extraClientOpts: Record<string, unknown> = {}) {
  const api = loadBridgeApi();
  const { appWin, hostWin } = pairWindows();
  const client = new api.YoYoBridge({
    targetOrigin: "https://host.example",
    targetWindow: hostWin,
    ownWindow: appWin,
    ...extraClientOpts,
  });
  const host = new api.YoYoBridge({
    targetOrigin: "https://app.example",
    targetWindow: appWin,
    ownWindow: hostWin,
  });
  return { api, appWin, hostWin, client, host };
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// PluginManifestVerifier
// ---------------------------------------------------------------------------

describe("PluginManifestVerifier schema validation", () => {
  it("accepts a well-formed manifest", () => {
    const v = new PluginManifestVerifier();
    const r = v.verify(makeManifest());
    assert.equal(r.ok, true, r.errors.join("; "));
    assert.equal(r.valid, true);
  });

  it("rejects non-objects, bad ids, bad versions, bad digests, unknown permissions", () => {
    const v = new PluginManifestVerifier();
    assert.equal(v.verify(null).ok, false);
    assert.equal(v.verify("nope").ok, false);
    assert.equal(v.verify(makeManifest({ id: "a/b c" })).ok, false);
    assert.equal(v.verify(makeManifest({ version: "1.2" })).ok, false);
    assert.equal(v.verify(makeManifest({ sha256: "xyz" })).ok, false);
    const badPerm = v.verify(makeManifest({ permissions: ["session:read", "shell:exec"] }));
    assert.equal(badPerm.ok, false);
    assert.match(badPerm.errors.join(" "), /shell:exec/);
    assert.equal(v.verify(makeManifest({ entry: "../evil.js" })).ok, false);
  });

  it("exposes the five canonical permissions", () => {
    assert.deepEqual([...PLUGIN_PERMISSIONS], [
      "session:read",
      "input:observe",
      "file:hook",
      "command:register",
      "ui:panel",
    ]);
  });
});

describe("PluginManifestVerifier SHA-256 digest", () => {
  it("verifies matching content and rejects tampered content (timing-safe)", () => {
    const manifest = makeManifest();
    const v = new PluginManifestVerifier();
    assert.equal(v.verifyDigest(manifest, "plugin-payload-v1"), true);
    assert.equal(v.verifyDigest(manifest, "plugin-payload-TAMPERED"), false);
    const ok = v.verify(manifest, "plugin-payload-v1");
    assert.equal(ok.ok, true, ok.errors.join("; "));
    assert.equal(ok.digest, sha256Hex("plugin-payload-v1"));
    const bad = v.verify(manifest, "plugin-payload-TAMPERED");
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(" "), /DIGEST_MISMATCH/);
  });

  it("hashes Buffer and string content identically; accepts Uint8Array", () => {
    const bytes = new TextEncoder().encode("plugin-payload-v1");
    assert.equal(sha256Hex(bytes), sha256Hex("plugin-payload-v1"));
    assert.equal(sha256Hex(Buffer.from("plugin-payload-v1")), sha256Hex("plugin-payload-v1"));
    const v = new PluginManifestVerifier();
    assert.equal(v.verifyDigest(makeManifest(), bytes), true);
  });
});

describe("PluginManifestVerifier signatures (fail-closed)", () => {
  it("verifies an Ed25519 signature and rejects a tampered manifest", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const manifest = makeManifest();
    const signed: PluginManifest = {
      ...manifest,
      signatureAlgorithm: "ed25519",
      signature: signManifestEd25519(manifest, privateKey),
    };
    const v = new PluginManifestVerifier({ publicKey });
    assert.equal(v.verify(signed).ok, true, v.verify(signed).errors.join("; "));
    const tampered = { ...signed, permissions: ["session:read", "ui:panel"] };
    assert.equal(v.verify(tampered).ok, false);
  });

  it("fails closed on an Ed25519 signature with no trusted key configured", () => {
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    const manifest = makeManifest();
    const signed: PluginManifest = {
      ...manifest,
      signatureAlgorithm: "ed25519",
      signature: signManifestEd25519(manifest, privateKey),
    };
    const v = new PluginManifestVerifier(); // no key trusted
    const r = v.verify(signed);
    assert.equal(r.ok, false);
    assert.match(r.errors.join(" "), /SIGNATURE/);
  });

  it("verifies HMAC-SHA256 signatures, fails closed without the secret, and enforces requireSignature", () => {
    const secret = "test-hmac-secret";
    const manifest = makeManifest();
    const signed: PluginManifest = {
      ...manifest,
      signatureAlgorithm: "hmac-sha256",
      signature: signManifestHmac(manifest, secret),
    };
    assert.equal(new PluginManifestVerifier({ hmacSecret: secret }).verify(signed).ok, true);
    assert.equal(new PluginManifestVerifier({ hmacSecret: "wrong" }).verify(signed).ok, false);
    assert.equal(new PluginManifestVerifier().verify(signed).ok, false);

    const unsigned = makeManifest();
    assert.equal(new PluginManifestVerifier().verify(unsigned).ok, true);
    const required = new PluginManifestVerifier({ requireSignature: true }).verify(unsigned);
    assert.equal(required.ok, false);
    assert.match(required.errors.join(" "), /SIGNATURE_MISSING/);
  });

  it("verifyPluginManifest one-shot helper works", () => {
    const manifest = makeManifest();
    assert.equal(verifyPluginManifest(manifest).ok, true);
    assert.equal(verifyPluginManifest(manifest, "wrong-content").ok, false);
  });
});

// ---------------------------------------------------------------------------
// PluginHost lifecycle + permissions + fault isolation
// ---------------------------------------------------------------------------

describe("PluginHost registration & lifecycle", () => {
  it("registers (enabled by default), disables, re-enables, and unloads at runtime", async () => {
    const host = new PluginHost();
    const events: string[] = [];
    const plugin: YoYoPluginModule = {
      activate: () => { events.push("activate"); },
      deactivate: () => { events.push("deactivate"); },
      onUnload: () => { events.push("onUnload"); },
      dispose: () => { events.push("dispose"); },
    };
    const res = await host.registerPlugin(makeManifest(), plugin, {
      content: "plugin-payload-v1",
    });
    assert.equal(res.ok, true, res.errors.join("; "));
    assert.equal(host.isEnabled("com.yoyo.test-plugin"), true);
    assert.deepEqual(events, ["activate"]);

    const off = await host.disablePlugin("com.yoyo.test-plugin");
    assert.equal(off.ok, true);
    assert.equal(host.isEnabled("com.yoyo.test-plugin"), false);
    assert.equal(host.getPlugin("com.yoyo.test-plugin")?.state, "disabled");

    const on = await host.enablePlugin("com.yoyo.test-plugin");
    assert.equal(on.ok, true);
    assert.equal(host.isEnabled("com.yoyo.test-plugin"), true);

    const gone = await host.unloadPlugin("com.yoyo.test-plugin");
    assert.equal(gone.ok, true);
    assert.equal(host.hasPlugin("com.yoyo.test-plugin"), false);
    assert.deepEqual(events, ["activate", "deactivate", "activate", "deactivate", "onUnload", "dispose"]);
  });

  it("fails closed: bad digest and duplicate ids are never registered", async () => {
    const host = new PluginHost();
    const bad = await host.registerPlugin(makeManifest(), {}, { content: "tampered" });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(" "), /DIGEST_MISMATCH/);
    assert.equal(host.hasPlugin("com.yoyo.test-plugin"), false);

    const first = await host.registerPlugin(makeManifest(), {});
    assert.equal(first.ok, true);
    const dup = await host.registerPlugin(makeManifest(), {});
    assert.equal(dup.ok, false);
    assert.match(dup.errors.join(" "), /DUPLICATE/);
    const replaced = await host.registerPlugin(makeManifest(), {}, { replace: true });
    assert.equal(replaced.ok, true);
  });

  it("records a throwing activate() as failed without crashing the host", async () => {
    const host = new PluginHost();
    const plugin: YoYoPluginModule = {
      activate: () => { throw new Error("activate boom"); },
    };
    const res = await host.registerPlugin(makeManifest(), plugin);
    assert.equal(res.ok, false);
    assert.equal(host.getPlugin("com.yoyo.test-plugin")?.state, "failed");
    assert.equal(host.isEnabled("com.yoyo.test-plugin"), false);
    // Host still usable afterwards.
    const other = await host.registerPlugin(
      makeManifest({ id: "com.yoyo.other" }),
      { activate: () => {} },
    );
    assert.equal(other.ok, true);
  });

  it("supports factory plugins and registers commands via the plugin context", async () => {
    const host = new PluginHost();
    let captured: YoYoPluginModule | undefined;
    const factory = (ctx: Parameters<NonNullable<YoYoPluginModule["activate"]>>[0]) => {
      ctx.registerCommand("echo", (params: unknown) => ({ echoed: params }));
      captured = { onConnect: () => "connected" };
      return captured;
    };
    const res = await host.registerPlugin(makeManifest(), factory as never);
    assert.equal(res.ok, true, res.errors.join("; "));
    assert.deepEqual(await host.invokeCommand("com.yoyo.test-plugin", "echo", { hi: 1 }), { echoed: { hi: 1 } });
    const report = await host.notifyConnect({ sessionId: "s-1" });
    assert.equal(report.results[0]?.status, "ok");
    assert.equal(report.results[0]?.value, "connected");
  });
});

describe("PluginHost permission sandboxing", () => {
  it("denies every gated context call without the permission (and records the denial)", async () => {
    const host = new PluginHost();
    let ctxRef: unknown;
    const plugin: YoYoPluginModule = {
      activate: (ctx) => {
        ctxRef = ctx;
        // No permissions in this manifest: every privileged call must throw.
        assert.throws(() => (ctx as never as { readSession: (s: unknown) => unknown }).readSession({ a: 1 }), PluginPermissionError);
        assert.throws(() => (ctx as never as { observeInput: (s: unknown) => unknown }).observeInput({ k: 1 }), PluginPermissionError);
        assert.throws(() => (ctx as never as { hookFileTransfer: (s: unknown) => unknown }).hookFileTransfer({ p: "x" }), PluginPermissionError);
        assert.throws(() => (ctx as never as { showPanel: (s: unknown) => unknown }).showPanel({}), PluginPermissionError);
        assert.throws(
          () => (ctx as never as { registerCommand: (n: string, f: () => void) => unknown }).registerCommand("x", () => {}),
          PluginPermissionError,
        );
      },
    };
    const manifest = makeManifest({ id: "com.yoyo.no-perms", permissions: [] });
    const res = await host.registerPlugin(manifest, plugin, {
      content: "plugin-payload-v1",
    });
    assert.equal(res.ok, true, res.errors.join("; "));
    assert.ok(ctxRef);
    // Host-level requirePermission also fails closed.
    assert.throws(() => host.requirePermission("com.yoyo.no-perms", "ui:panel"), PluginPermissionError);
    assert.throws(() => host.requirePermission("missing.plugin", "ui:panel"), /not registered/);
  });

  it("allows gated calls when the permission is granted, and drops nothing silently", async () => {
    const host = new PluginHost();
    const plugin: YoYoPluginModule = {
      activate: (ctx) => {
        const session = ctx.readSession({ sessionId: "s-9" });
        assert.equal(session.sessionId, "s-9");
        ctx.observeInput({ key: "a" });
        ctx.hookFileTransfer({ path: "/tmp/x" });
        ctx.showPanel({ title: "Panel" });
      },
    };
    const manifest = makeManifest({
      id: "com.yoyo.all-perms",
      permissions: ["session:read", "input:observe", "file:hook", "command:register", "ui:panel"],
    });
    const res = await host.registerPlugin(manifest, plugin);
    assert.equal(res.ok, true, res.errors.join("; "));
    assert.equal(host.listPanels("com.yoyo.all-perms").length, 1);
  });

  it("permission-gates lifecycle hooks: onFileTransfer without file:hook is denied, not dispatched", async () => {
    const host = new PluginHost();
    let fileCalls = 0;
    let connectCalls = 0;
    const plugin: YoYoPluginModule = {
      onFileTransfer: () => { fileCalls += 1; },
      onConnect: () => { connectCalls += 1; },
    };
    // Has session:read but NOT file:hook.
    const res = await host.registerPlugin(
      makeManifest({ id: "com.yoyo.hook-gated", permissions: ["session:read"] }),
      plugin,
    );
    assert.equal(res.ok, true, res.errors.join("; "));
    const fileReport = await host.notifyFileTransfer({ path: "/tmp/x", transferId: "t-1" });
    assert.equal(fileCalls, 0);
    assert.equal(fileReport.results[0]?.status, "denied");
    assert.equal(host.getPlugin("com.yoyo.hook-gated")?.deniedCount, 1);

    const connectReport = await host.notifyConnect({ sessionId: "s-2" });
    assert.equal(connectCalls, 1);
    assert.equal(connectReport.results[0]?.status, "ok");
  });
});

describe("PluginHost fault isolation", () => {
  it("isolates a crashing hook: counted, reported, host keeps serving other plugins", async () => {
    const errors: unknown[] = [];
    const host = new PluginHost({ onError: (info) => errors.push(info) });
    const bad: YoYoPluginModule = {
      onConnect: () => { throw new Error("kaboom"); },
    };
    const good: YoYoPluginModule = {
      onConnect: () => "fine",
    };
    await host.registerPlugin(makeManifest({ id: "com.yoyo.crashy" }), bad);
    await host.registerPlugin(makeManifest({ id: "com.yoyo.good" }), good);

    const report = await host.notifyConnect({ sessionId: "s-3" });
    const byId = Object.fromEntries(report.results.map((r) => [r.pluginId, r]));
    assert.equal(byId["com.yoyo.crashy"]?.status, "error");
    assert.match(String(byId["com.yoyo.crashy"]?.error), /kaboom/);
    assert.equal(byId["com.yoyo.good"]?.status, "ok");
    assert.equal(byId["com.yoyo.good"]?.value, "fine");
    assert.equal(errors.length, 1);
    assert.equal(host.getPlugin("com.yoyo.crashy")?.errorCount, 1);
    // Async rejections are isolated the same way.
    await host.registerPlugin(makeManifest({ id: "com.yoyo.async-crashy" }), {
      onHealth: async () => { throw new Error("async boom"); },
    });
    const health = await host.notifyHealth({ status: "degraded" });
    assert.equal(health.results.find((r) => r.pluginId === "com.yoyo.async-crashy")?.status, "error");
  });

  it("quarantines a repeatedly-crashing plugin after maxHookErrors", async () => {
    const host = new PluginHost({ maxHookErrors: 2 });
    let calls = 0;
    await host.registerPlugin(makeManifest({ id: "com.yoyo.loopy" }), {
      onHealth: () => { calls += 1; throw new Error("always fails"); },
    });
    await host.notifyHealth({ status: "x" });
    await host.notifyHealth({ status: "x" });
    const rec = host.getPlugin("com.yoyo.loopy");
    assert.equal(rec?.errorCount, 2);
    assert.equal(rec?.quarantined, true);
    assert.equal(rec?.enabled, false);
    await host.notifyHealth({ status: "x" });
    assert.equal(calls, 2, "quarantined plugin must receive no further hooks");
  });

  it("survives a throwing host onError callback and a throwing plugin deactivate", async () => {
    const host = new PluginHost({
      onError: () => { throw new Error("host callback boom"); },
    });
    await host.registerPlugin(makeManifest({ id: "com.yoyo.noisy" }), {
      onHealth: () => { throw new Error("plugin boom"); },
      deactivate: () => { throw new Error("deactivate boom"); },
    });
    const report = await host.notifyHealth({ status: "x" });
    assert.equal(report.results[0]?.status, "error");
    const off = await host.disablePlugin("com.yoyo.noisy");
    assert.equal(off.ok, true);
    assert.equal(host.isEnabled("com.yoyo.noisy"), false);
  });

  it("command dispatch: registered handler wins, onCommand fanout fallback, unknown command errors cleanly", async () => {
    const host = new PluginHost();
    await host.registerPlugin(makeManifest({ id: "com.yoyo.cmdreg", permissions: ["command:register"] }), {
      activate: (ctx) => {
        ctx.registerCommand("greet", (params: { name?: string }) => `hello ${params?.name ?? "?"}`);
      },
    });
    await host.registerPlugin(makeManifest({ id: "com.yoyo.cmdhook", permissions: ["command:register"] }), {
      onCommand: (_ctx, command) => `handled:${command.name}`,
    });
    assert.equal(await host.invokeCommand("com.yoyo.cmdreg", "greet", { name: "yoyo" }), "hello yoyo");

    const dispatched = await host.dispatchCommand({ name: "greet", params: { name: "host" } });
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.value, "hello host");

    const fanned = await host.dispatchCommand({ name: "anything-else" });
    assert.equal(fanned.ok, true);
    assert.equal(fanned.value, "handled:anything-else");

    const unknown = new PluginHost();
    const missing = await unknown.dispatchCommand("nope");
    assert.equal(missing.ok, false);
    assert.match(String(missing.error), /NOT_FOUND|no enabled plugin/);
  });
});

// ---------------------------------------------------------------------------
// YoYoBridge — origin lock, CSPRNG, allowlist, RPC, timeout, destroy
// ---------------------------------------------------------------------------

describe("YoYoBridge origin lock", () => {
  it("refuses '*' and invalid targetOrigins at construction", () => {
    const api = loadBridgeApi();
    assert.throws(() => new api.YoYoBridge({ targetOrigin: "*" }), /\*/);
    assert.throws(() => new api.YoYoBridge({}), /targetOrigin/);
    assert.throws(() => new api.YoYoBridge({ targetOrigin: "notaurl" }), /targetOrigin/);
    assert.throws(() => new api.YoYoBridge({ targetOrigin: "ftp://x.example" }), /targetOrigin/);
    assert.throws(
      () => new api.YoYoBridge({ targetOrigin: "https://ok.example", allowedOrigins: ["*"] }),
      /\*/,
    );
    assert.equal(api.isValidOrigin("https://host.example"), true);
    assert.equal(api.isValidOrigin("*"), false);
    assert.equal(api.isValidOrigin(""), false);
    assert.equal(api.normalizeOrigin("https://Host.Example/path?q=1"), "https://host.example");
  });

  it("always posts with the pinned origin, never '*'", async () => {
    const api = loadBridgeApi();
    const posts: Array<{ message: unknown; origin: unknown }> = [];
    const fakePost = (message: unknown, origin: unknown) => posts.push({ message, origin });
    const bridge = new api.YoYoBridge({
      targetOrigin: "https://host.example",
      postMessage: fakePost,
    });
    bridge.handle("ping", () => "pong");
    const p = bridge.invoke("ping", { n: 1 }, 500);
    // The request went out synchronously with the pinned origin.
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.origin, "https://host.example");
    assert.notEqual(posts[0]?.origin, "*");
    const req = posts[0]?.message as { kind: string; id: string };
    assert.equal(req.kind, "request");
    // Deliver the response through a fake peer window to settle the RPC.
    const { appWin } = { appWin: null as never };
    void appWin;
    p.then(() => {}).catch(() => {});
    await delay(30);
    bridge.destroy();
    await assert.rejects(p, /destroyed/i);
  });

  it("rejects inbound messages from mismatched origins (counted, hook fired, handler untouched)", async () => {
    const { appWin, client, host } = makeBridgePair();
    let handled = 0;
    host.handle("secret", () => { handled += 1; return "leaked"; });
    let pushed: unknown = null;
    client.on("evt", (params: unknown) => { pushed = params; });

    // Forged push + forged request from an evil origin.
    appWin._dispatch(
      { __yoyoBridge: 1, kind: "push", method: "evt", params: { evil: true } },
      "https://evil.example",
    );
    appWin._dispatch(
      { __yoyoBridge: 1, kind: "request", id: "forged-1", method: "secret", params: {} },
      "https://evil.example",
    );
    assert.equal(pushed, null);
    assert.equal(handled, 0);
    assert.equal(client.stats().rejectedOrigin, 2);

    // The legitimate origin still works end to end.
    assert.equal(await client.invoke("secret", {}), "leaked");
    assert.equal(handled, 1);
    client.destroy();
    host.destroy();
  });
});

describe("YoYoBridge CSPRNG ids & capability allowlist", () => {
  it("generates 8k unique UUID-shaped ids and never touches Math.random", () => {
    const api = loadBridgeApi();
    const seen = new Set<string>();
    for (let i = 0; i < 8000; i++) seen.add(api.randomId());
    assert.equal(seen.size, 8000);
    for (const id of seen) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // The bridge source must not use Math.random anywhere (UU's flaw).
    // (Checked on code with comments stripped: the header documents the flaw.)
    const bridgeCode = bridgeSrc
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    assert.equal(/Math\.random/.test(bridgeCode), false);
    assert.match(bridgeSrc, /randomUUID|getRandomValues/);
    assert.equal(/postMessage\([^)]*["']\*["']/.test(bridgeCode), false);
  });

  it("enforces the capability allowlist on invoke/notify", async () => {
    const { client, host } = makeBridgePair({ allowedMethods: ["ping", "getTicket"] });
    host.handle("ping", () => "pong");
    host.handle("getTicket", () => "ticket-123");
    assert.equal(await client.invoke("ping", null), "pong");
    await assert.rejects(client.invoke("setSystemConfig", {}), /allowlist/);
    assert.throws(() => client.notify("setSystemConfig", {}), /allowlist/);
    client.notify("ping", null); // allowed, must not throw
    client.destroy();
    host.destroy();
  });
});

describe("YoYoBridge RPC", () => {
  it("round-trips typed RPC both ways and propagates handler errors", async () => {
    const { client, host } = makeBridgePair();
    host.handle("echo", (params: unknown) => params);
    host.handle("boom", () => { throw new Error("native boom"); });
    host.handle("asyncBoom", async () => { throw new Error("async native boom"); });

    assert.deepEqual(await client.invoke("echo", { a: [1, 2], b: "x" }), { a: [1, 2], b: "x" });
    await assert.rejects(client.invoke("boom", null), /native boom/);
    await assert.rejects(client.invoke("asyncBoom", null), /async native boom/);
    await assert.rejects(client.invoke("noSuchMethod", null), /NO_HANDLER|no handler/);

    // Reverse direction: host -> client handler.
    client.handle("hostEcho", (params: unknown) => ({ back: params }));
    assert.deepEqual(await host.invoke("hostEcho", 42), { back: 42 });
    client.destroy();
    host.destroy();
  });

  it("times out cleanly: pending entry removed, late response ignored", async () => {
    const { client, host } = makeBridgePair();
    host.handle("hang", () => new Promise(() => {}));
    host.handle("late", () => new Promise((r) => setTimeout(() => r("too-late"), 150)));

    const t0 = Date.now();
    await assert.rejects(client.invoke("hang", null, 60), (err: Error & { code?: string }) => {
      assert.equal(err.code, "ERR_BRIDGE_TIMEOUT");
      return true;
    });
    assert.ok(Date.now() - t0 < 2000, "timeout must fire promptly");
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().timeouts, 1);

    await assert.rejects(client.invoke("late", null, 50), /timed out/);
    await delay(220); // late response arrives after the timeout
    assert.equal(client.stats().pending, 0);
    client.destroy();
    host.destroy();
  });

  it("delivers pushes, supports unsubscribe, and hello/ready handshake", async () => {
    const { appWin, client, host } = makeBridgePair();
    const seen: unknown[] = [];
    const off = client.on("tick", (params: unknown) => seen.push(params));
    host.notify("tick", { n: 1 });
    host.notify("tick", { n: 2 });
    off();
    host.notify("tick", { n: 3 });
    assert.deepEqual(seen, [{ n: 1 }, { n: 2 }]);

    const helloP = client.hello(1000);
    // The native peer answers `hello` with `ready` delivered to the app window.
    appWin._dispatch(
      { __yoyoBridge: 1, kind: "ready", protocol: "yoyo-bridge/1" },
      "https://host.example",
    );
    const ready = await helloP;
    assert.equal(ready.protocol, "yoyo-bridge/1");
    assert.equal(client.isReady(), true);
    client.destroy();
    host.destroy();
  });

  it("destroy() removes listeners, rejects pending RPCs, and blocks further calls", async () => {
    const { appWin, hostWin, client, host } = makeBridgePair();
    host.handle("hang", () => new Promise(() => {}));
    const pending = client.invoke("hang", null, 5000);
    const expectation = assert.rejects(pending, /destroyed/i);
    assert.equal(client.stats().pending, 1);

    client.destroy();
    await expectation;
    assert.equal(appWin._listeners.size, 0, "client listener must be removed");
    assert.equal(client.stats().pending, 0);
    await assert.rejects(client.invoke("hang", null), /destroyed/i);
    assert.throws(() => client.notify("tick", {}), /destroyed/i);
    client.destroy(); // idempotent
    host.destroy();
    assert.equal(hostWin._listeners.size, 0);
  });

  it("loads as a plain browser script (UMD global) with 0 errors", () => {
    const api = loadBridgeApi();
    assert.ok(api);
    assert.equal(typeof api.YoYoBridge, "function");
    assert.equal(typeof api.createBridge, "function");
    assert.equal(api.PROTOCOL, "yoyo-bridge/1");
    // Source-level hardening invariants.
    assert.match(bridgeSrc, /ERR_BRIDGE_ORIGIN_STAR/);
    assert.match(bridgeSrc, /ERR_BRIDGE_TIMEOUT/);
    const bridgeCodeOnly = bridgeSrc
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    // No wildcard postMessage target: the only "*" literals are validation
    // comparisons against the forbidden value itself.
    assert.equal(/postMessage\([^)]*["']\*["']/.test(bridgeCodeOnly), false);
    assert.equal(/Math\.random/.test(bridgeCodeOnly), false);
    // SDK source never falls back to Math.random ids either.
    assert.equal(/Math\.random/.test(sdkSrc), false);
  });
});
