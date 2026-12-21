/**
 * v7 collaboration module tests (apps/controller/v7-collab.js).
 *
 * Run via: node --test test/v7-collab.test.ts  (or npm test)
 *
 * Points:
 *  - SessionChatPanel: sending valid text, rejecting empty / >2000 chars,
 *    msgId dedup on receive, unread badge count while collapsed & reset on
 *    setOpen(true), ring cap of 200 history entries.
 *  - XSS safety: receiving `<img src=x onerror=alert(1)>` renders as literal
 *    textContent with zero <img> child elements.
 *  - ClipboardHistory: text/image/file entries, consecutive dedup,
 *    maxEntries eviction cap, click-to-resend hook, clear().
 *  - Null-safe construction when DOM elements are omitted.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Window } from "happy-dom";

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, "..", "apps", "controller", "v7-collab.js");
const source = readFileSync(scriptPath, "utf8");

/** Fresh happy-dom Window with the module eval'd, exposing window.YoYoCollab. */
function createEnv(): any {
  const win = new Window();
  win.eval(source);
  return win;
}

/** Build a SessionChatPanel with all elements attached. */
function buildChat(win: any, opts: any = {}) {
  const doc = win.document;
  const listEl = doc.createElement("ul");
  const inputEl = doc.createElement("input");
  const sendBtnEl = doc.createElement("button");
  const badgeEl = doc.createElement("span");
  doc.body.append(listEl, inputEl, sendBtnEl, badgeEl);
  const chat = new win.YoYoCollab.SessionChatPanel({
    doc,
    listEl,
    inputEl,
    sendBtnEl,
    badgeEl,
    selfName: opts.selfName || "alice",
    hooks: opts.hooks || {},
    open: opts.open,
  });
  return { chat, listEl, inputEl, sendBtnEl, badgeEl };
}

// ---------------------------------------------------------------------------
// Module surface
// ---------------------------------------------------------------------------

test("YoYoCollab exposes SessionChatPanel and ClipboardHistory", () => {
  const win = createEnv();
  const api = win.YoYoCollab;
  assert.ok(api, "window.YoYoCollab exists");
  assert.equal(typeof api.SessionChatPanel, "function");
  assert.equal(typeof api.ClipboardHistory, "function");
});

// ---------------------------------------------------------------------------
// SessionChatPanel — sending
// ---------------------------------------------------------------------------

test("sendMessage appends a trimmed local message and invokes sendChat hook", () => {
  const win = createEnv();
  const sent: any[] = [];
  const { chat, listEl, inputEl } = buildChat(win, {
    hooks: { sendChat: (evt: any) => sent.push(evt) },
  });
  inputEl.value = "  hello world  ";
  const msgId = chat.sendMessage(inputEl.value);
  assert.ok(msgId, "returns a msgId");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].msgId, msgId);
  assert.equal(sent[0].sender, "alice");
  assert.equal(sent[0].text, "hello world");
  assert.ok(typeof sent[0].timestampMs === "number");
  // local message appended and rendered
  assert.equal(chat.getMessages().length, 1);
  assert.equal(listEl.children.length, 1);
  assert.match(listEl.children[0].textContent!, /hello world/);
  // input cleared
  assert.equal(inputEl.value, "");
});

test("sendMessage rejects empty and >2000 char text", () => {
  const win = createEnv();
  const sent: any[] = [];
  const { chat, listEl } = buildChat(win, { hooks: { sendChat: (e: any) => sent.push(e) } });
  assert.equal(chat.sendMessage(""), null);
  assert.equal(chat.sendMessage("   \t  "), null);
  assert.equal(chat.sendMessage(null as any), null);
  assert.equal(chat.sendMessage("x".repeat(2001)), null);
  assert.equal(sent.length, 0);
  assert.equal(chat.getMessages().length, 0);
  assert.equal(listEl.children.length, 0);
  // exactly 2000 chars is fine
  assert.ok(chat.sendMessage("y".repeat(2000)));
  assert.equal(sent.length, 1);
});

test("sendMessage generates unique msgIds", () => {
  const win = createEnv();
  const { chat } = buildChat(win);
  const ids = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const id = chat.sendMessage("msg " + i);
    assert.ok(id);
    ids.add(id!);
  }
  assert.equal(ids.size, 50);
});

// ---------------------------------------------------------------------------
// SessionChatPanel — receiving & dedup
// ---------------------------------------------------------------------------

test("receiveMessage deduplicates by msgId", () => {
  const win = createEnv();
  const { chat } = buildChat(win);
  const msg = { msgId: "peer-1", sender: "bob", text: "hi", timestampMs: 1000 };
  assert.ok(chat.receiveMessage(msg));
  assert.equal(chat.receiveMessage(msg), null, "duplicate dropped");
  assert.equal(chat.receiveMessage({ ...msg }), null, "duplicate dropped again");
  assert.equal(chat.getMessages().length, 1);
  // a different msgId still comes through
  assert.ok(chat.receiveMessage({ ...msg, msgId: "peer-2" }));
  assert.equal(chat.getMessages().length, 2);
});

test("receiveMessage without msgId is ignored", () => {
  const win = createEnv();
  const { chat } = buildChat(win);
  assert.equal(chat.receiveMessage(null as any), null);
  assert.equal(chat.receiveMessage({ sender: "bob", text: "no id" }), null);
  assert.equal(chat.getMessages().length, 0);
});

test("history ring caps at 200 messages", () => {
  const win = createEnv();
  const { chat } = buildChat(win);
  for (let i = 0; i < 250; i++) {
    chat.receiveMessage({ msgId: "m" + i, sender: "bob", text: "t" + i, timestampMs: i });
  }
  const msgs = chat.getMessages();
  assert.equal(msgs.length, 200);
  // oldest 50 evicted; newest kept, oldest-first order preserved
  assert.equal(msgs[0].msgId, "m50");
  assert.equal(msgs[199].msgId, "m249");
  // evicted ids no longer dedup-block new messages
  assert.ok(chat.receiveMessage({ msgId: "m0", sender: "bob", text: "replayed", timestampMs: 999 }));
});

test("getMessages returns a shallow copy (mutating it does not affect history)", () => {
  const win = createEnv();
  const { chat } = buildChat(win);
  chat.receiveMessage({ msgId: "a", sender: "bob", text: "x", timestampMs: 1 });
  const copy = chat.getMessages();
  copy.length = 0;
  assert.equal(chat.getMessages().length, 1);
});

// ---------------------------------------------------------------------------
// SessionChatPanel — unread badge & open state
// ---------------------------------------------------------------------------

test("unread badge increments while collapsed and resets on setOpen(true)", () => {
  const win = createEnv();
  const { chat, badgeEl } = buildChat(win, { open: false });
  assert.equal(chat.open, false);
  assert.equal(chat.unreadCount, 0);

  chat.receiveMessage({ msgId: "a", sender: "bob", text: "1", timestampMs: 1 });
  chat.receiveMessage({ msgId: "b", sender: "bob", text: "2", timestampMs: 2 });
  chat.receiveMessage({ msgId: "c", sender: "bob", text: "3", timestampMs: 3 });
  assert.equal(chat.unreadCount, 3);
  assert.equal(badgeEl.textContent, "3");
  assert.equal(badgeEl.hasAttribute("hidden"), false);

  // opening resets unread and hides badge
  chat.setOpen(true);
  assert.equal(chat.unreadCount, 0);
  assert.equal(badgeEl.textContent, "");
  assert.equal(badgeEl.hasAttribute("hidden"), true);

  // messages received while open do not raise unread
  chat.receiveMessage({ msgId: "d", sender: "bob", text: "4", timestampMs: 4 });
  assert.equal(chat.unreadCount, 0);
  assert.equal(badgeEl.hasAttribute("hidden"), true);
});

// ---------------------------------------------------------------------------
// SessionChatPanel — XSS safety
// ---------------------------------------------------------------------------

test("message text renders as escaped textContent, never as HTML", () => {
  const win = createEnv();
  const { chat, listEl } = buildChat(win);
  chat.receiveMessage({
    msgId: "xss-1",
    sender: "<script>alert(2)</script>",
    text: "<img src=x onerror=alert(1)>",
    timestampMs: 1,
  });
  const items = listEl.children;
  assert.equal(items.length, 1);
  // zero img elements created — the payload stays literal text
  assert.equal(listEl.querySelectorAll("img").length, 0);
  assert.equal(listEl.querySelectorAll("script").length, 0);
  const text = items[0].textContent || "";
  assert.match(text, /<img src=x onerror=alert\(1\)>/);
  assert.match(text, /<script>alert\(2\)<\/script>/);
});

// ---------------------------------------------------------------------------
// ClipboardHistory
// ---------------------------------------------------------------------------

function makeClip(win: any, opts: any = {}) {
  const doc = win.document;
  const listEl = doc.createElement("ul");
  doc.body.append(listEl);
  const hooks = opts.hooks || {};
  const clip = new win.YoYoCollab.ClipboardHistory({
    doc,
    listEl,
    maxEntries: opts.maxEntries,
    hooks,
  });
  return { clip, listEl };
}

test("ClipboardHistory stores text/image/file entries newest-first", () => {
  const win = createEnv();
  const { clip } = makeClip(win);
  const text = { kind: "text", text: "hello", sha256: "aaa", timestampMs: 1 };
  const image = { kind: "image", mime: "image/png", base64: "iVBOR", sha256: "bbb", timestampMs: 2 };
  const file = { kind: "file", files: [{ name: "report.pdf", size: 2048, path: "/tmp/report.pdf" }], timestampMs: 3 };
  clip.push(text);
  clip.push(image);
  clip.push(file);
  const entries = clip.getEntries();
  assert.equal(entries.length, 3);
  assert.equal(entries[0].kind, "file"); // newest first
  assert.equal(entries[1].kind, "image");
  assert.equal(entries[2].kind, "text");
  assert.equal(entries[2].text, "hello");
  // timestamp auto-stamped when missing
  const late = clip.push({ kind: "text", text: "no ts" });
  assert.ok(typeof late!.timestampMs === "number");
});

test("ClipboardHistory dedupes consecutive identical entries", () => {
  const win = createEnv();
  const { clip } = makeClip(win);
  const a = { kind: "text", text: "same", sha256: "s1", timestampMs: 1 };
  clip.push(a);
  clip.push({ kind: "text", text: "same", sha256: "s1", timestampMs: 2 });
  assert.equal(clip.getEntries().length, 1);
  // without sha256, dedup falls back to text
  clip.push({ kind: "text", text: "bytext", timestampMs: 3 });
  clip.push({ kind: "text", text: "bytext", timestampMs: 4 });
  assert.equal(clip.getEntries().length, 2);
  // non-consecutive duplicates are kept
  clip.push({ kind: "text", text: "other", timestampMs: 5 });
  clip.push({ kind: "text", text: "bytext", timestampMs: 6 });
  assert.equal(clip.getEntries().length, 4);
  // invalid kinds rejected
  assert.equal(clip.push({ kind: "audio", data: "x" } as any), null);
  assert.equal(clip.push(null as any), null);
});

test("ClipboardHistory evicts beyond maxEntries and renders safe DOM", () => {
  const win = createEnv();
  const { clip, listEl } = makeClip(win, { maxEntries: 3 });
  for (let i = 0; i < 6; i++) {
    clip.push({ kind: "text", text: "item " + i, timestampMs: i });
  }
  const entries = clip.getEntries();
  assert.equal(entries.length, 3);
  assert.equal(entries[0].text, "item 5");
  assert.equal(entries[2].text, "item 3");
  // DOM list mirrors the cap: newest item first
  assert.equal(listEl.children.length, 3);
  assert.match(listEl.children[0].textContent || "", /item 5/);
  assert.match(listEl.children[2].textContent || "", /item 3/);
});

test("ClipboardHistory click-to-resend fires hooks.onResend with the entry", () => {
  const win = createEnv();
  const resent: any[] = [];
  const { clip, listEl } = makeClip(win, { hooks: { onResend: (e: any) => resent.push(e) } });
  const entry = { kind: "text", text: "resend me", timestampMs: 7 };
  clip.push(entry);
  const li = listEl.children[0];
  li.dispatchEvent(new win.Event("click", { bubbles: true }));
  assert.equal(resent.length, 1);
  assert.equal(resent[0].text, "resend me");
  assert.equal(resent[0].timestampMs, 7);
});

test("ClipboardHistory clear() empties entries and DOM", () => {
  const win = createEnv();
  const { clip, listEl } = makeClip(win);
  clip.push({ kind: "text", text: "one", timestampMs: 1 });
  clip.push({ kind: "text", text: "two", timestampMs: 2 });
  assert.equal(listEl.children.length, 2);
  clip.clear();
  assert.equal(clip.getEntries().length, 0);
  assert.equal(listEl.children.length, 0);
});

test("module loads under CommonJS require as well", () => {
  const mod = { exports: {} as any };
  const fn = new Function("module", "globalThis", `${source}; return module.exports;`);
  const api = fn(mod, globalThis);
  assert.ok(api && typeof api.SessionChatPanel === "function");
  assert.ok(api && typeof api.ClipboardHistory === "function");
  // null-safe: works with no DOM at all
  const chat = new api.SessionChatPanel({});
  chat.sendMessage("still works");
  assert.equal(chat.getMessages().length, 1);
});
