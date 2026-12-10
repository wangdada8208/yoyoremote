/* YoYoRemote controller — v8 Visual Keymapping Studio v2.
 *
 * Zero-build ES module (also attaches window.YoYoKeymapStudioV8).
 *
 * Exports:
 *   - KeymapStudioV2   visual overlay editor over the remote surface
 *   - KEYMAP_CONTROL_TYPES / KEYMAP_PRESETS / KEYMAP_SHARE_PREFIX
 *   - encodeShareCode / decodeShareCode / normalizeKeymapBinding
 *   - createKeymapStudioV2(opts)
 *
 * Control types mirror the v8 protocol KeymapAction kinds exactly:
 *   single_key, direction_swipehold (virtual joystick pad),
 *   directional_mouse_scroll, macro_sequence (timed step chains),
 *   radial_wheel (segmented wheel).
 *
 * Every binding carries interactive overlay placement: rel_x / rel_y
 * percentages (0..100 of the remote surface) plus a pixel radius.
 * Profiles sync to the agent as `keymap.profile.sync` messages and can be
 * shared as a portable Base64url Share Code (`YYK8.…`) or plain JSON.
 *
 * All DOM mount points are optional: missing elements are skipped silently,
 * so DOM-only tests keep passing with zero JS errors.
 */

function rootObj() {
  if (typeof window !== "undefined" && window) return window;
  return globalThis;
}

function docOf(opts) {
  if (opts && opts.doc) return opts.doc;
  if (typeof document !== "undefined") return document;
  return null;
}

function storageOf(opts) {
  if (opts && opts.storage) return opts.storage;
  try {
    if (typeof localStorage !== "undefined" && localStorage) return localStorage;
  } catch (e) { /* storage unavailable (private mode) — persistence is optional */ }
  try {
    if (globalThis && globalThis.localStorage) return globalThis.localStorage;
  } catch (e) { /* ignore */ }
  return null;
}

function clampNum(v, min, max, fallback) {
  var n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function round2(v) {
  return Math.round(Number(v) * 100) / 100;
}

function deepClone(v) {
  if (v === undefined) return undefined;
  if (typeof structuredClone === "function") {
    try { return structuredClone(v); } catch (e) { /* fall through */ }
  }
  return JSON.parse(JSON.stringify(v));
}

var _uidCounter = 0;
function genId(prefix) {
  _uidCounter += 1;
  var rand = Math.floor(Math.random() * 0xffffff).toString(16);
  return (prefix || "vk") + "-" + Date.now().toString(36) + "-" + _uidCounter.toString(36) + "-" + rand;
}

function customEventOf(doc, name, detail) {
  var CE = null;
  try {
    if (doc && doc.defaultView && typeof doc.defaultView.CustomEvent === "function") CE = doc.defaultView.CustomEvent;
  } catch (e) { /* ignore */ }
  if (!CE && typeof CustomEvent !== "undefined") CE = CustomEvent;
  if (!CE) return null;
  try { return new CE(name, { detail: detail, bubbles: true, cancelable: false }); } catch (e) { return null; }
}

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

var KEYMAP_CONTROL_TYPES = [
  "single_key",
  "direction_swipehold",
  "directional_mouse_scroll",
  "macro_sequence",
  "radial_wheel",
];

var KEYMAP_SHARE_PREFIX = "YYK8:";

var TYPE_ALIASES = {
  single: "single_key",
  singlekey: "single_key",
  combo: "single_key",
  chord: "single_key",
  key: "single_key",
  joystick: "direction_swipehold",
  swipehold: "direction_swipehold",
  directionswipehold: "direction_swipehold",
  wasd: "direction_swipehold",
  pad: "direction_swipehold",
  scroll: "directional_mouse_scroll",
  mouse_scroll: "directional_mouse_scroll",
  directionalmousescroll: "directional_mouse_scroll",
  wheel_scroll: "directional_mouse_scroll",
  macro: "macro_sequence",
  macsequence: "macro_sequence",
  macsequence_steps: "macro_sequence",
  sequence: "macro_sequence",
  radial: "radial_wheel",
  wheel: "radial_wheel",
  radialmenu: "radial_wheel",
};

function normalizeKind(raw) {
  if (typeof raw !== "string" || !raw) return null;
  if (KEYMAP_CONTROL_TYPES.indexOf(raw) >= 0) return raw;
  var key = raw.toLowerCase().replace(/[\s-]+/g, "_");
  if (KEYMAP_CONTROL_TYPES.indexOf(key) >= 0) return key;
  var compact = key.replace(/_/g, "");
  if (TYPE_ALIASES[key]) return TYPE_ALIASES[key];
  if (TYPE_ALIASES[compact]) return TYPE_ALIASES[compact];
  return null;
}

var DEFAULT_RADII = {
  single_key: 27,
  direction_swipehold: 58,
  directional_mouse_scroll: 40,
  macro_sequence: 30,
  radial_wheel: 64,
};

var DEFAULT_WASD_KEYS = ["KeyW", "KeyA", "KeyS", "KeyD"];
var DEFAULT_SCROLL_DELTA = 3;
var DEFAULT_SCROLL_SENSITIVITY = 50;
var DEADZONE = 0.15;

/* ------------------------------------------------------------------ */
/* Base64url (pure JS — no environment assumptions)                    */
/* ------------------------------------------------------------------ */

var B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8ToBytes(str) {
  var out = [];
  if (typeof TextEncoder !== "undefined") {
    return Array.prototype.slice.call(new TextEncoder().encode(str));
  }
  var encoded = unescape(encodeURIComponent(str));
  for (var i = 0; i < encoded.length; i++) out.push(encoded.charCodeAt(i) & 0xff);
  return out;
}

function bytesToUtf8(bytes) {
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder().decode(new Uint8Array(bytes));
  }
  var s = "";
  for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i] & 0xff);
  return decodeURIComponent(escape(s));
}

function base64UrlEncode(str) {
  var bytes = utf8ToBytes(String(str));
  var out = "";
  for (var i = 0; i < bytes.length; i += 3) {
    var b0 = bytes[i];
    var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    var b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET.charAt(b0 >> 2);
    out += B64_ALPHABET.charAt(((b0 & 3) << 4) | (b1 >> 4));
    out += i + 1 < bytes.length ? B64_ALPHABET.charAt(((b1 & 15) << 2) | (b2 >> 6)) : "=";
    out += i + 2 < bytes.length ? B64_ALPHABET.charAt(b2 & 63) : "=";
  }
  return out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(text) {
  var s = String(text).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4 !== 0) s += "=";
  var bytes = [];
  for (var i = 0; i < s.length; i += 4) {
    var c0 = B64_ALPHABET.indexOf(s.charAt(i));
    var c1 = B64_ALPHABET.indexOf(s.charAt(i + 1));
    var pad2 = s.charAt(i + 2) === "=";
    var pad3 = s.charAt(i + 3) === "=";
    var c2 = pad2 ? 0 : B64_ALPHABET.indexOf(s.charAt(i + 2));
    var c3 = pad3 ? 0 : B64_ALPHABET.indexOf(s.charAt(i + 3));
    if (c0 < 0 || c1 < 0 || (!pad2 && c2 < 0) || (!pad3 && c3 < 0)) {
      throw new Error("invalid base64url share code");
    }
    bytes.push(((c0 << 2) | (c1 >> 4)) & 0xff);
    if (!pad2) bytes.push((((c1 & 15) << 4) | (c2 >> 2)) & 0xff);
    if (!pad3) bytes.push((((c2 & 3) << 6) | c3) & 0xff);
  }
  return bytesToUtf8(bytes);
}

/* ------------------------------------------------------------------ */
/* Binding normalization                                               */
/* ------------------------------------------------------------------ */

function pickPos(binding, jsonKey, camelKey, shortKey, nestedObj, nestedKey, fallback) {
  var v;
  if (binding[jsonKey] !== undefined) v = binding[jsonKey];
  else if (binding[camelKey] !== undefined) v = binding[camelKey];
  else if (binding[shortKey] !== undefined) v = binding[shortKey];
  else if (nestedObj && nestedObj[nestedKey] !== undefined) v = nestedObj[nestedKey];
  return clampNum(v, 0, 100, fallback);
}

function normalizeMacroSteps(rawSteps, fallbackKey) {
  var steps = [];
  if (Array.isArray(rawSteps)) {
    for (var i = 0; i < rawSteps.length; i++) {
      var s = rawSteps[i] || {};
      if (typeof s === "string") {
        steps.push({ action: "key_press", key: s, delayMs: 0 });
        continue;
      }
      steps.push({
        action: String(s.action || s.type || "key_press"),
        key: s.key || s.code || fallbackKey || undefined,
        delayMs: Math.round(clampNum(s.delayMs !== undefined ? s.delayMs : s.delay, 0, 60000, 0)),
      });
    }
  }
  if (!steps.length) steps.push({ action: "key_press", key: fallbackKey, delayMs: 0 });
  return steps.slice(0, 256);
}

function normalizeRadialSegments(binding, action, wheelSegments) {
  var rawSegs = binding.segments || (action && action.segments) || null;
  var rawKeys = (action && action.keys) || binding.keys || null;
  var segs = [];
  if (Array.isArray(rawSegs)) {
    for (var i = 0; i < rawSegs.length; i++) {
      var s = rawSegs[i] || {};
      if (typeof s === "string") segs.push({ label: s, key: s });
      else segs.push({
        label: String(s.label || s.key || s.name || ("Seg" + (i + 1))),
        key: String(s.key || s.code || s.label || ("Seg" + (i + 1))),
      });
    }
  }
  if (!segs.length && Array.isArray(rawKeys)) {
    for (var j = 0; j < rawKeys.length; j++) segs.push({ label: String(rawKeys[j]), key: String(rawKeys[j]) });
  }
  while (segs.length < wheelSegments) {
    var n = segs.length + 1;
    segs.push({ label: "Seg" + n, key: "Key" + n });
  }
  return segs.slice(0, wheelSegments);
}

function normalizeKeymapBinding(input) {
  var b = input && typeof input === "object" ? input : {};
  var actionIn = b.action && typeof b.action === "object" ? b.action : {};
  var kind =
    normalizeKind(actionIn.kind) ||
    normalizeKind(b.type) ||
    normalizeKind(b.kind) ||
    (b.key || actionIn.key || b.keys || actionIn.keys ? "single_key" : "single_key");
  var icon = b.icon && typeof b.icon === "object" ? b.icon : {};
  var position = icon.position && typeof icon.position === "object" ? icon.position : {};
  var extraIn = b.extra && typeof b.extra === "object" ? b.extra : {};

  var source = String(
    b.source || b.label || actionIn.key || b.key || (Array.isArray(actionIn.keys) ? actionIn.keys[0] : null) || "Key"
  );
  var label = String(b.label || b.displayName || b.display_name || source);
  var displayName = String(b.display_name || b.displayName || label);

  var relX = pickPos(b, "rel_x", "relX", "x", position, "rel_x", 80);
  var relY = pickPos(b, "rel_y", "relY", "y", position, "rel_y", 80);
  var radius = clampNum(
    b.radius !== undefined ? b.radius : icon.radius,
    12, 120, DEFAULT_RADII[kind] || 27
  );
  var visibility = b.visibility !== undefined ? !!b.visibility : (b.visible !== undefined ? !!b.visible : true);

  var action = { kind: kind };
  var extra = {
    press_can_be_dragged: extraIn.press_can_be_dragged !== undefined ? !!extraIn.press_can_be_dragged : true,
    press_and_lock: extraIn.press_and_lock !== undefined ? !!extraIn.press_and_lock : false,
  };

  if (kind === "single_key") {
    var key = String(actionIn.key || b.key || source);
    action.key = key;
    var keys = actionIn.keys || b.keys;
    if (Array.isArray(keys) && keys.length > 1) action.keys = keys.map(String).slice(0, 64);
  } else if (kind === "direction_swipehold") {
    var wasd = (actionIn.keys || b.keys || extraIn.keys || DEFAULT_WASD_KEYS).map(String).slice(0, 4);
    while (wasd.length < 4) wasd.push(DEFAULT_WASD_KEYS[wasd.length]);
    action.keys = wasd;
    action.durationMs = Math.round(clampNum(
      actionIn.durationMs !== undefined ? actionIn.durationMs : b.durationMs, 0, 60000, 450));
    extra.directions = { up: wasd[0], left: wasd[1], down: wasd[2], right: wasd[3] };
  } else if (kind === "directional_mouse_scroll") {
    action.delta = clampNum(
      actionIn.delta !== undefined ? actionIn.delta : b.delta, -1000, 1000, DEFAULT_SCROLL_DELTA);
    var sens = clampNum(
      b.sensitivity !== undefined ? b.sensitivity :
        (extraIn.sensitivity !== undefined ? extraIn.sensitivity : actionIn.sensitivity),
      1, 100, DEFAULT_SCROLL_SENSITIVITY);
    action.sensitivity = Math.round(sens);
    extra.sensitivity = Math.round(sens);
  } else if (kind === "macro_sequence") {
    action.steps = normalizeMacroSteps(
      actionIn.steps || b.steps || extraIn.steps, actionIn.key || b.key || source);
  } else if (kind === "radial_wheel") {
    var segsCount = Math.round(clampNum(
      actionIn.wheelSegments !== undefined ? actionIn.wheelSegments : b.wheelSegments, 2, 32, 8));
    action.wheelSegments = segsCount;
    action.angleDeg = clampNum(
      actionIn.angleDeg !== undefined ? actionIn.angleDeg : b.angleDeg, -360, 360, 0);
    var segments = normalizeRadialSegments(b, actionIn, segsCount);
    action.segments = segments;
    action.keys = segments.map(function (s) { return s.key; });
  }

  return {
    id: String(b.id || genId("vk")),
    source: source,
    label: label,
    displayName: displayName,
    type: kind,
    kind: kind,
    rel_x: round2(relX),
    rel_y: round2(relY),
    radius: Math.round(radius),
    visibility: visibility,
    action: action,
    extra: extra,
  };
}

/* ------------------------------------------------------------------ */
/* Official presets                                                    */
/* ------------------------------------------------------------------ */

function presetBinding(raw) { return normalizeKeymapBinding(raw); }

function buildPresets() {
  var fps = {
    name: "FPS Shooter",
    profileId: "preset-fps-shooter",
    platform: "win",
    bindings: [
      presetBinding({ label: "Move", source: "WASD", type: "direction_swipehold", rel_x: 17, rel_y: 68, radius: 58, keys: ["KeyW", "KeyA", "KeyS", "KeyD"], durationMs: 600 }),
      presetBinding({ label: "Fire", source: "MOUSE_PRIMARY", type: "single_key", key: "MouseLeft", rel_x: 88, rel_y: 72, radius: 34 }),
      presetBinding({ label: "Aim", source: "AimScroll", type: "directional_mouse_scroll", rel_x: 72, rel_y: 62, radius: 40, delta: -3, sensitivity: 65 }),
      presetBinding({ label: "Jump", source: "Space", type: "single_key", key: "Space", rel_x: 93, rel_y: 52, radius: 27 }),
      presetBinding({ label: "Reload", source: "KeyR", type: "single_key", key: "KeyR", rel_x: 84, rel_y: 40, radius: 26 }),
      presetBinding({ label: "Crouch", source: "KeyC", type: "single_key", key: "KeyC", rel_x: 70, rel_y: 30, radius: 26 }),
      presetBinding({ label: "Sprint", source: "ShiftLeft", type: "single_key", key: "ShiftLeft", rel_x: 30, rel_y: 38, radius: 26, extra: { press_and_lock: true } }),
      presetBinding({ label: "Weapons", source: "WeaponWheel", type: "radial_wheel", rel_x: 50, rel_y: 78, radius: 62, wheelSegments: 8, segments: [
        { label: "Rifle", key: "Digit1" }, { label: "Pistol", key: "Digit2" },
        { label: "SMG", key: "Digit3" }, { label: "Shotgun", key: "Digit4" },
        { label: "Sniper", key: "Digit5" }, { label: "Grenade", key: "KeyG" },
        { label: "Melee", key: "KeyV" }, { label: "Medkit", key: "KeyH" },
      ] }),
      presetBinding({ label: "QuickSwap", source: "QuickSwap", type: "macro_sequence", rel_x: 60, rel_y: 18, radius: 30, steps: [
        { action: "key_press", key: "Digit2", delayMs: 0 },
        { action: "delay", delayMs: 120 },
        { action: "key_press", key: "Digit1", delayMs: 0 },
        { action: "delay", delayMs: 80 },
        { action: "key_press", key: "MouseLeft", delayMs: 0 },
      ] }),
    ],
  };
  var moba = {
    name: "MOBA Arena",
    profileId: "preset-moba-arena",
    platform: "win",
    bindings: [
      presetBinding({ label: "Move", source: "WASD", type: "direction_swipehold", rel_x: 16, rel_y: 70, radius: 56, durationMs: 500 }),
      presetBinding({ label: "Q", source: "KeyQ", type: "single_key", key: "KeyQ", rel_x: 80, rel_y: 74, radius: 31 }),
      presetBinding({ label: "W", source: "KeyW", type: "single_key", key: "KeyW", rel_x: 90, rel_y: 62, radius: 31 }),
      presetBinding({ label: "E", source: "KeyE", type: "single_key", key: "KeyE", rel_x: 84, rel_y: 48, radius: 31 }),
      presetBinding({ label: "R", source: "KeyR", type: "single_key", key: "KeyR", rel_x: 72, rel_y: 56, radius: 34 }),
      presetBinding({ label: "Shop", source: "ShopWheel", type: "radial_wheel", rel_x: 50, rel_y: 16, radius: 60, wheelSegments: 8, segments: [
        { label: "Blade", key: "Digit1" }, { label: "Shield", key: "Digit2" },
        { label: "Boots", key: "Digit3" }, { label: "Potion", key: "Digit4" },
        { label: "Ward", key: "Digit5" }, { label: "Ping", key: "KeyP" },
        { label: "Recall", key: "KeyB" }, { label: "Boost", key: "KeyF" },
      ] }),
      presetBinding({ label: "CameraZoom", source: "CameraZoom", type: "directional_mouse_scroll", rel_x: 64, rel_y: 86, radius: 38, delta: 2, sensitivity: 40 }),
      presetBinding({ label: "BackBuy", source: "BackBuy", type: "macro_sequence", rel_x: 36, rel_y: 14, radius: 30, steps: [
        { action: "key_press", key: "KeyB", delayMs: 0 },
        { action: "delay", delayMs: 2500 },
        { action: "key_press", key: "Digit1", delayMs: 0 },
        { action: "delay", delayMs: 150 },
        { action: "key_press", key: "Enter", delayMs: 0 },
      ] }),
    ],
  };
  var mmo = {
    name: "MMO Productivity",
    profileId: "preset-mmo-productivity",
    platform: "win",
    bindings: [
      presetBinding({ label: "Strafe", source: "WASD", type: "direction_swipehold", rel_x: 17, rel_y: 70, radius: 54, durationMs: 400 }),
      presetBinding({ label: "Rotation", source: "Rotation", type: "macro_sequence", rel_x: 86, rel_y: 66, radius: 36, steps: [
        { action: "key_press", key: "Digit1", delayMs: 0 },
        { action: "delay", delayMs: 350 },
        { action: "key_press", key: "Digit2", delayMs: 0 },
        { action: "delay", delayMs: 350 },
        { action: "key_press", key: "Digit3", delayMs: 0 },
        { action: "delay", delayMs: 500 },
        { action: "key_press", key: "Digit4", delayMs: 0 },
      ] }),
      presetBinding({ label: "Mounts", source: "MountWheel", type: "radial_wheel", rel_x: 50, rel_y: 82, radius: 62, wheelSegments: 8, segments: [
        { label: "Ground", key: "F1" }, { label: "Flying", key: "F2" },
        { label: "Water", key: "F3" }, { label: "Fast", key: "F4" },
        { label: "Tools", key: "F5" }, { label: "Pet", key: "F6" },
        { label: "Dance", key: "F7" }, { label: "Sit", key: "F8" },
      ] }),
      presetBinding({ label: "Jump", source: "Space", type: "single_key", key: "Space", rel_x: 92, rel_y: 44, radius: 27 }),
      presetBinding({ label: "Target", source: "Tab", type: "single_key", key: "Tab", rel_x: 78, rel_y: 30, radius: 27 }),
      presetBinding({ label: "MinimapZoom", source: "MinimapZoom", type: "directional_mouse_scroll", rel_x: 14, rel_y: 18, radius: 38, delta: 4, sensitivity: 55 }),
      presetBinding({ label: "Drink", source: "KeyH", type: "single_key", key: "KeyH", rel_x: 66, rel_y: 48, radius: 26 }),
    ],
  };
  return { "FPS Shooter": fps, "MOBA Arena": moba, "MMO Productivity": mmo };
}

var KEYMAP_PRESETS = buildPresets();
var PRESET_ALIASES = {
  fps: "FPS Shooter",
  fpsshooter: "FPS Shooter",
  shooter: "FPS Shooter",
  moba: "MOBA Arena",
  mobaarena: "MOBA Arena",
  arena: "MOBA Arena",
  mmo: "MMO Productivity",
  mmoproductivity: "MMO Productivity",
  productivity: "MMO Productivity",
};

/* ------------------------------------------------------------------ */
/* Share-code encode/decode (module-level pure helpers)                */
/* ------------------------------------------------------------------ */

function profileEnvelope(profile) {
  var p = profile && typeof profile === "object" ? profile : {};
  var bindings = p.bindings || p.virtual_keys || [];
  return {
    v: 2,
    kind: "yoyo-keymap-profile",
    name: String(p.name || "Custom"),
    profileId: String(p.profileId || p.id || "custom-profile"),
    platform: String(p.platform || "win"),
    version: Math.max(0, Math.floor(Number(p.version) || 1)),
    bindings: (Array.isArray(bindings) ? bindings : []).map(function (b) { return deepClone(b); }),
  };
}

function encodeShareCode(profile) {
  var env = profileEnvelope(
    profile && profile.bindings ? profile :
    { name: profile && profile.name, bindings: profile && profile.bindings });
  return KEYMAP_SHARE_PREFIX + base64UrlEncode(JSON.stringify(env));
}

function decodeShareCode(code) {
  if (typeof code !== "string" || !code.trim()) throw new Error("empty share code");
  var text = code.trim();
  var jsonText;
  if (text.indexOf(KEYMAP_SHARE_PREFIX) === 0) {
    jsonText = base64UrlDecode(text.slice(KEYMAP_SHARE_PREFIX.length));
  } else if (text.charAt(0) === "{") {
    jsonText = text;
  } else {
    jsonText = base64UrlDecode(text);
  }
  var parsed = JSON.parse(jsonText);
  var env = profileEnvelope(parsed);
  if (!Array.isArray(env.bindings) || !env.bindings.length) {
    throw new Error("share code contains no bindings");
  }
  env.bindings = env.bindings.map(function (b) { return normalizeKeymapBinding(b); });
  return env;
}

/* ------------------------------------------------------------------ */
/* KeymapStudioV2                                                      */
/* ------------------------------------------------------------------ */

class KeymapStudioV2 {
  constructor(opts) {
    var o = opts || {};
    this.doc = docOf(o);
    this.hooks = o.hooks || {};
    this.roomId = o.roomId || "room";
    this.profileId = o.profileId || "custom-profile";
    this.profileName = o.name || o.profileName || "Custom";
    this.platform = o.platform || "win";
    this.version = Math.max(0, Math.floor(Number(o.version) || 1));
    this.storage = storageOf(o);
    this.storageKey = o.storageKey || "yoyo.v8.keymap.draft";
    this.persistDraft = !!o.persistDraft;
    this.destroyed = false;
    this.bindings = [];
    this._selectedId = null;
    this._drag = null;

    var initial = o.bindings || (o.profile && (o.profile.bindings || o.profile.virtual_keys)) || null;
    this.selectedPreset = null;
    if (initial && initial.length) {
      this.profileName = (o.profile && o.profile.name) || this.profileName;
      this.profileId = (o.profile && o.profile.profileId) || this.profileId;
      var self = this;
      initial.forEach(function (b) { self.bindings.push(normalizeKeymapBinding(b)); });
    } else if (o.preset) {
      this.applyPreset(o.preset, { silent: true });
    } else if (this.persistDraft) {
      this._loadDraft();
    }

    this.stageEl = o.stageEl || o.overlayEl || o.containerEl || o.rootEl || null;
    this._buildDom(o);
    this._bindDocPointer();
    this.render();
  }

  /* -------- profile access -------- */

  getProfile() {
    var bindings = this.bindings.map(function (b) { return deepClone(b); });
    return {
      name: this.profileName,
      profileId: this.profileId,
      version: this.version,
      platform: this.platform,
      bindings: bindings,
      virtual_keys: deepClone(bindings),
    };
  }

  get profile() { return this.getProfile(); }

  setProfile(profile) {
    var env = profileEnvelope(profile || {});
    this.profileName = env.name;
    this.profileId = env.profileId;
    this.platform = env.platform;
    this.version = env.version;
    this.bindings = env.bindings.map(function (b) { return normalizeKeymapBinding(b); });
    this.selectedPreset = null;
    this._saveDraft();
    this.render();
    this._emitChange("profile.set");
    return this.getProfile();
  }

  listPresets() { return Object.keys(KEYMAP_PRESETS); }
  getPresetNames() { return this.listPresets(); }

  getPreset(name) {
    var canonical = this._presetCanonicalName(name);
    if (!canonical) return null;
    return deepClone(KEYMAP_PRESETS[canonical]);
  }

  _presetCanonicalName(name) {
    if (typeof name !== "string") return null;
    if (KEYMAP_PRESETS[name]) return name;
    var key = name.toLowerCase().replace(/[\s_-]+/g, "");
    if (PRESET_ALIASES[key]) return PRESET_ALIASES[key];
    var names = Object.keys(KEYMAP_PRESETS);
    for (var i = 0; i < names.length; i++) {
      if (names[i].toLowerCase().replace(/[\s_-]+/g, "") === key) return names[i];
    }
    return null;
  }

  applyPreset(name, opts) {
    var canonical = this._presetCanonicalName(name);
    if (!canonical) return null;
    var preset = deepClone(KEYMAP_PRESETS[canonical]);
    this.profileName = preset.name;
    this.profileId = preset.profileId;
    this.platform = preset.platform || "win";
    this.version = Math.max(1, Math.floor(Number(preset.version) || 1));
    this.bindings = preset.bindings.map(function (b) { return normalizeKeymapBinding(b); });
    this.selectedPreset = canonical;
    this._saveDraft();
    this.render();
    if (!opts || !opts.silent) this._emitChange("preset.apply", { preset: canonical });
    return canonical;
  }

  loadPreset(name) { return this.applyPreset(name); }
  usePreset(name) { return this.applyPreset(name); }

  /* -------- binding CRUD -------- */

  getBindings() { return this.bindings.map(function (b) { return deepClone(b); }); }
  getBinding(idOrSource) {
    var found = this._find(idOrSource);
    return found ? deepClone(found) : null;
  }

  _find(idOrSource) {
    if (!this.bindings.length) return null;
    if (typeof idOrSource === "number") return this.bindings[idOrSource] || null;
    for (var i = 0; i < this.bindings.length; i++) {
      var b = this.bindings[i];
      if (b.id === idOrSource || b.source === idOrSource || b.label === idOrSource) return b;
    }
    return null;
  }

  addBinding(input) {
    if (this.destroyed && input && input._force) { /* still allow */ }
    var b = normalizeKeymapBinding(input || {});
    this.bindings.push(b);
    this._saveDraft();
    this.render();
    this._emitChange("binding.add", { bindingId: b.id });
    return deepClone(b);
  }

  addKey(input) { return this.addBinding(input); }
  addVirtualKey(input) { return this.addBinding(input); }

  removeBinding(idOrSource) {
    var idx = -1;
    if (typeof idOrSource === "number") idx = idOrSource;
    else {
      for (var i = 0; i < this.bindings.length; i++) {
        if (this.bindings[i].id === idOrSource || this.bindings[i].source === idOrSource) { idx = i; break; }
      }
    }
    if (idx < 0 || idx >= this.bindings.length) return false;
    this.bindings.splice(idx, 1);
    this._saveDraft();
    this.render();
    this._emitChange("binding.remove", { index: idx });
    return true;
  }

  deleteBinding(idOrSource) { return this.removeBinding(idOrSource); }

  updateBinding(idOrSource, patch) {
    var b = this._find(idOrSource);
    if (!b || !patch || typeof patch !== "object") return null;
    var merged = Object.assign({}, deepClone(b), deepClone(patch));
    if (patch.action) merged.action = Object.assign({}, deepClone(b.action), deepClone(patch.action));
    var normalized = normalizeKeymapBinding(merged);
    normalized.id = b.id;
    var idx = this.bindings.indexOf(b);
    this.bindings[idx] = normalized;
    this._saveDraft();
    this.render();
    this._emitChange("binding.update", { bindingId: b.id });
    return deepClone(normalized);
  }

  setBindingPosition(idOrSource, relX, relY) { return this.moveBinding(idOrSource, relX, relY); }

  moveBinding(idOrSource, relX, relY) {
    var b = this._find(idOrSource);
    if (!b) return null;
    b.rel_x = round2(clampNum(relX, 0, 100, b.rel_x));
    b.rel_y = round2(clampNum(relY, 0, 100, b.rel_y));
    this._positionEl(b);
    this._saveDraft();
    return deepClone(b);
  }

  resizeBinding(idOrSource, radius) {
    var b = this._find(idOrSource);
    if (!b) return null;
    b.radius = Math.round(clampNum(radius, 12, 120, b.radius));
    this.render();
    return deepClone(b);
  }

  setBindingVisible(idOrSource, visible) {
    var b = this._find(idOrSource);
    if (!b) return null;
    b.visibility = !!visible;
    this.render();
    return deepClone(b);
  }

  toggleBindingVisibility(idOrSource) {
    var b = this._find(idOrSource);
    if (!b) return null;
    return this.setBindingVisible(b.id, !b.visibility);
  }

  selectBinding(idOrSource) {
    var b = this._find(idOrSource);
    this._selectedId = b ? b.id : null;
    this._markSelected();
    return b ? deepClone(b) : null;
  }

  getSelectedBinding() {
    if (!this._selectedId) return null;
    var b = this._find(this._selectedId);
    return b ? deepClone(b) : null;
  }

  bindingsByType(type) {
    var kind = normalizeKind(type) || type;
    return this.bindings
      .filter(function (b) { return b.type === kind; })
      .map(function (b) { return deepClone(b); });
  }

  getBindingsByType(type) { return this.bindingsByType(type); }

  /* -------- resolution helpers -------- */

  resolveJoystick(bindingOrId, dx, dy) {
    var b = typeof bindingOrId === "object" && bindingOrId && bindingOrId.action
      ? bindingOrId : this._find(bindingOrId);
    var keys = (b && b.action && b.action.keys) || DEFAULT_WASD_KEYS;
    var x = clampNum(dx, -1, 1, 0);
    var y = clampNum(dy, -1, 1, 0);
    var magnitude = Math.sqrt(x * x + y * y);
    if (magnitude > 1) { x /= magnitude; y /= magnitude; magnitude = 1; }
    var angleDeg = magnitude < DEADZONE ? 0 : Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360);
    var active = [];
    var vertical = null;
    var horizontal = null;
    if (magnitude >= DEADZONE) {
      if (Math.abs(y) >= Math.abs(x)) {
        vertical = y < 0 ? "up" : "down";
        active.push(keys[vertical === "up" ? 0 : 2]);
        if (Math.abs(x) > 0.45) {
          horizontal = x < 0 ? "left" : "right";
          active.push(keys[horizontal === "left" ? 1 : 3]);
        }
      } else {
        horizontal = x < 0 ? "left" : "right";
        active.push(keys[horizontal === "left" ? 1 : 3]);
        if (Math.abs(y) > 0.45) {
          vertical = y < 0 ? "up" : "down";
          active.push(keys[vertical === "up" ? 0 : 2]);
        }
      }
    }
    return {
      x: round2(x), y: round2(y),
      magnitude: round2(magnitude),
      angleDeg: angleDeg,
      deadzone: DEADZONE,
      vertical: vertical,
      horizontal: horizontal,
      primary: vertical || horizontal,
      keys: active,
      key: active[0] || null,
      durationMs: b && b.action ? b.action.durationMs : undefined,
    };
  }

  computeWheelDelta(bindingOrId, ticks) {
    var b = typeof bindingOrId === "object" && bindingOrId && bindingOrId.action
      ? bindingOrId : this._find(bindingOrId);
    var delta = b && b.action && Number.isFinite(b.action.delta) ? b.action.delta : DEFAULT_SCROLL_DELTA;
    var sens = b && b.extra && Number.isFinite(b.extra.sensitivity)
      ? b.extra.sensitivity
      : (b && b.action && Number.isFinite(b.action.sensitivity) ? b.action.sensitivity : DEFAULT_SCROLL_SENSITIVITY);
    var t = clampNum(ticks === undefined ? 1 : ticks, -100, 100, 1);
    return round2(delta * (sens / DEFAULT_SCROLL_SENSITIVITY) * t);
  }

  resolveRadialSegment(bindingOrId, angleDeg) {
    var b = typeof bindingOrId === "object" && bindingOrId && bindingOrId.action
      ? bindingOrId : this._find(bindingOrId);
    if (!b || b.type !== "radial_wheel") return null;
    var segments = (b.action && b.action.segments) || [];
    var count = (b.action && b.action.wheelSegments) || segments.length || 8;
    var start = (b.action && Number.isFinite(b.action.angleDeg) ? b.action.angleDeg : 0);
    var rel = ((Number(angleDeg) - start) % 360 + 360) % 360;
    var index = Math.floor((rel / 360) * count) % count;
    var seg = segments[index] || { label: "Seg" + (index + 1), key: "Key" + (index + 1) };
    return {
      index: index,
      segmentIndex: index,
      label: seg.label,
      key: seg.key,
      angleDeg: round2(rel),
      wheelSegments: count,
    };
  }

  executeMacro(bindingOrId) {
    var b = typeof bindingOrId === "object" && bindingOrId && bindingOrId.action
      ? bindingOrId : this._find(bindingOrId);
    if (!b || b.type !== "macro_sequence") return [];
    var steps = (b.action.steps || []).map(function (s) { return deepClone(s); });
    var total = 0;
    for (var i = 0; i < steps.length; i++) total += steps[i].delayMs || 0;
    var self = this;
    steps.forEach(function (step) {
      if (self.hooks.onMacroStep) { try { self.hooks.onMacroStep(step, deepClone(b)); } catch (e) { /* hook errors must not break the studio */ } }
      if (step.key && self.hooks.onKey) { try { self.hooks.onKey(step.key, deepClone(b)); } catch (e) { /* ignore */ } }
      if (step.key && self.hooks.sendKey) { try { self.hooks.sendKey({ kind: "key.down", code: step.key, key: step.key }); } catch (e) { /* ignore */ } }
    });
    return steps;
  }

  macroTotalDelayMs(bindingOrId) {
    var b = typeof bindingOrId === "object" && bindingOrId && bindingOrId.action
      ? bindingOrId : this._find(bindingOrId);
    if (!b || !b.action || !b.action.steps) return 0;
    return b.action.steps.reduce(function (sum, s) { return sum + (s.delayMs || 0); }, 0);
  }

  /* -------- press / trigger -------- */

  pressBinding(idOrSource, opts) {
    var o = opts || {};
    var b = this._find(idOrSource);
    if (!b) return null;
    var payload = null;
    if (b.type === "single_key") {
      payload = {
        bindingId: b.id, type: "single_key",
        key: b.action.key, keys: b.action.keys ? b.action.keys.slice() : [b.action.key],
      };
      this._callHook("onKey", [b.action.key, deepClone(b)]);
      this._callHook("sendKey", [{ kind: "key.down", code: b.action.key, key: b.action.key }]);
    } else if (b.type === "direction_swipehold") {
      var resolved = this.resolveJoystick(b,
        o.x !== undefined ? o.x : (b._vector ? b._vector.x : 0),
        o.y !== undefined ? o.y : (b._vector ? b._vector.y : -1));
      payload = Object.assign({ bindingId: b.id, type: "direction_swipehold" }, resolved);
    } else if (b.type === "directional_mouse_scroll") {
      payload = {
        bindingId: b.id, type: "directional_mouse_scroll",
        delta: this.computeWheelDelta(b, o.ticks !== undefined ? o.ticks : 1),
        ticks: o.ticks !== undefined ? o.ticks : 1,
        sensitivity: b.extra.sensitivity,
      };
    } else if (b.type === "macro_sequence") {
      var steps = this.executeMacro(b);
      payload = { bindingId: b.id, type: "macro_sequence", steps: steps, totalDelayMs: this.macroTotalDelayMs(b) };
    } else if (b.type === "radial_wheel") {
      var seg = this.resolveRadialSegment(b, o.angleDeg !== undefined ? o.angleDeg : b.action.angleDeg || 0);
      payload = Object.assign({ bindingId: b.id, type: "radial_wheel" }, seg);
      if (seg && this.hooks.onKey) this._callHook("onKey", [seg.key, deepClone(b)]);
    }
    if (payload) {
      this._callHook("onAction", [deepClone(payload), deepClone(b)]);
      this._callHook("onPress", [deepClone(b), deepClone(payload)]);
      this._dispatch("keymap:press", { binding: deepClone(b), payload: deepClone(payload) });
    }
    return payload;
  }

  triggerBinding(idOrSource, opts) { return this.pressBinding(idOrSource, opts); }
  fireBinding(idOrSource, opts) { return this.pressBinding(idOrSource, opts); }
  activateBinding(idOrSource, opts) { return this.pressBinding(idOrSource, opts); }

  _callHook(name, args) {
    var fn = this.hooks[name];
    if (typeof fn !== "function") return;
    try { fn.apply(null, args); } catch (e) { /* hook errors must not break the studio */ }
  }

  _dispatch(name, detail) {
    if (!this.doc || typeof this.doc.dispatchEvent !== "function") return;
    var ev = customEventOf(this.doc, name, detail);
    if (ev) { try { this.doc.dispatchEvent(ev); } catch (e) { /* ignore */ } }
  }

  _emitChange(kind, extra) {
    var detail = { kind: kind, profile: this.getProfile() };
    if (extra) Object.assign(detail, extra);
    this._dispatch("keymap:change", detail);
    this._callHook("onChange", [detail]);
  }

  /* -------- share code / sync -------- */

  exportShareCode() { return encodeShareCode(this.getProfile()); }
  exportCode() { return this.exportShareCode(); }
  toShareCode() { return this.exportShareCode(); }
  getShareCode() { return this.exportShareCode(); }

  exportJSON() { return JSON.stringify(profileEnvelope(this.getProfile()), null, 2); }
  toJSONText() { return this.exportJSON(); }

  importShareCode(code, opts) {
    var o = opts || {};
    try {
      var env = decodeShareCode(code);
      this.setProfile(env);
      this._callHook("onImport", [this.getProfile(), code]);
      return { ok: true, profile: this.getProfile(), applied: o.apply !== false };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  }

  importCode(code, opts) { return this.importShareCode(code, opts); }
  importJSON(text) {
    try {
      var parsed = JSON.parse(String(text));
      this.setProfile(parsed);
      return { ok: true, profile: this.getProfile() };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  }

  buildSyncMessage(roomId) {
    if (!this.bindings.length) return null;
    return {
      v: 1,
      type: "keymap.profile.sync",
      roomId: roomId || this.roomId || "room",
      profileId: this.profileId,
      name: this.profileName,
      bindings: this.bindings.map(function (b) {
        return {
          source: b.source,
          label: b.label,
          type: b.type,
          rel_x: b.rel_x,
          rel_y: b.rel_y,
          radius: b.radius,
          action: deepClone(b.action),
        };
      }),
      version: this.version,
    };
  }

  sync(roomId) {
    var msg = this.buildSyncMessage(roomId);
    if (!msg) return null;
    this.version += 1;
    msg.version = this.version;
    this._send(msg);
    this._dispatch("keymap.profile.sync", msg);
    this._callHook("onSync", [deepClone(msg)]);
    return msg;
  }

  _send(msg) {
    if (typeof this.hooks.send === "function") { try { this.hooks.send(msg); return; } catch (e) { /* fall through */ } }
    if (typeof this.hooks.sendMessage === "function") { try { this.hooks.sendMessage(msg); return; } catch (e) { /* ignore */ } }
  }

  /* -------- persistence (opt-in draft) -------- */

  _saveDraft() {
    if (!this.persistDraft || !this.storage) return;
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(profileEnvelope(this.getProfile())));
    } catch (e) { /* storage full/blocked — draft is best-effort */ }
  }

  _loadDraft() {
    if (!this.storage) return false;
    try {
      var raw = this.storage.getItem(this.storageKey);
      if (!raw) return false;
      var env = profileEnvelope(JSON.parse(raw));
      if (!env.bindings.length) return false;
      this.profileName = env.name;
      this.profileId = env.profileId;
      this.version = env.version;
      this.bindings = env.bindings.map(function (b) { return normalizeKeymapBinding(b); });
      return true;
    } catch (e) { return false; }
  }

  saveDraft() { this.persistDraft = true; this._saveDraft(); }
  loadDraft() { var ok = this._loadDraft(); if (ok) { this.render(); this._emitChange("draft.load"); } return ok; }

  /* -------- DOM -------- */

  _buildDom(o) {
    var doc = this.doc;
    this.rootEl = o.rootEl || null;
    if (!doc || typeof doc.createElement !== "function") { this.stageEl = null; return; }

    var host = this.stageEl;
    var wrapper = doc.createElement("div");
    wrapper.className = "v8-keymap-studio";
    wrapper.setAttribute("data-v8-keymap-studio", "");

    var stage = doc.createElement("div");
    stage.className = "v8-keymap-stage";
    stage.setAttribute("data-v8-keymap-stage", "");
    wrapper.appendChild(stage);

    var toolbar = doc.createElement("div");
    toolbar.className = "v8-keymap-toolbar";
    var self = this;
    Object.keys(KEYMAP_PRESETS).forEach(function (presetName) {
      var btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "v8-keymap-preset-btn";
      btn.setAttribute("data-preset", presetName);
      btn.textContent = presetName;
      btn.addEventListener("click", function () { self.applyPreset(presetName); });
      toolbar.appendChild(btn);
    });
    var exportBtn = doc.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "v8-keymap-export-btn";
    exportBtn.setAttribute("data-keymap-action", "export-share");
    exportBtn.textContent = "Export Share Code";
    exportBtn.addEventListener("click", function () {
      var ta = wrapper.querySelector("[data-keymap-share-text]");
      if (ta) ta.value = self.exportShareCode();
    });
    toolbar.appendChild(exportBtn);
    var syncBtn = doc.createElement("button");
    syncBtn.type = "button";
    syncBtn.className = "v8-keymap-sync-btn";
    syncBtn.setAttribute("data-keymap-action", "sync");
    syncBtn.textContent = "Sync Profile";
    syncBtn.addEventListener("click", function () { self.sync(); });
    toolbar.appendChild(syncBtn);
    wrapper.appendChild(toolbar);

    var shareBox = doc.createElement("div");
    shareBox.className = "v8-keymap-share-box";
    var ta = doc.createElement("textarea");
    ta.className = "v8-keymap-share-text";
    ta.setAttribute("data-keymap-share-text", "");
    ta.rows = 3;
    ta.placeholder = "YYK8:… share code or JSON";
    shareBox.appendChild(ta);
    var importBtn = doc.createElement("button");
    importBtn.type = "button";
    importBtn.className = "v8-keymap-import-btn";
    importBtn.setAttribute("data-keymap-action", "import-share");
    importBtn.textContent = "Import";
    importBtn.addEventListener("click", function () { self.importShareCode(ta.value); });
    shareBox.appendChild(importBtn);
    var jsonBtn = doc.createElement("button");
    jsonBtn.type = "button";
    jsonBtn.className = "v8-keymap-json-btn";
    jsonBtn.setAttribute("data-keymap-action", "import-json");
    jsonBtn.textContent = "Import JSON";
    jsonBtn.addEventListener("click", function () { self.importJSON(ta.value); });
    shareBox.appendChild(jsonBtn);
    wrapper.appendChild(shareBox);

    var list = doc.createElement("div");
    list.className = "v8-keymap-list";
    list.setAttribute("data-v8-keymap-list", "");
    wrapper.appendChild(list);
    this.listEl = list;
    this.shareTextEl = ta;

    if (host && typeof host.appendChild === "function") {
      host.appendChild(wrapper);
      this.stageEl = stage;
      this.rootEl = wrapper;
    } else if (doc.body && typeof doc.body.appendChild === "function") {
      doc.body.appendChild(wrapper);
      this.stageEl = stage;
      this.rootEl = wrapper;
    } else {
      this.stageEl = stage;
      this.rootEl = wrapper;
    }
  }

  _elForId(id) {
    if (!this.stageEl || typeof this.stageEl.querySelector !== "function") return null;
    return this.stageEl.querySelector('[data-binding-id="' + id + '"]');
  }

  _positionEl(binding) {
    var el = this._elForId(binding.id);
    if (!el || !el.style) return;
    el.style.left = binding.rel_x + "%";
    el.style.top = binding.rel_y + "%";
  }

  _markSelected() {
    if (!this.stageEl || typeof this.stageEl.querySelectorAll !== "function") return;
    var els = this.stageEl.querySelectorAll(".v8-keymap-key");
    for (var i = 0; i < els.length; i++) {
      var on = els[i].getAttribute("data-binding-id") === this._selectedId;
      if (on) els[i].classList.add("is-selected");
      else els[i].classList.remove("is-selected");
    }
  }

  render() {
    if (!this.doc || !this.stageEl) { this.renderList(); return; }
    var doc = this.doc;
    var stage = this.stageEl;
    while (stage.firstChild) stage.removeChild(stage.firstChild);
    var self = this;
    this.bindings.forEach(function (b) {
      if (!b.visibility) return;
      var el = doc.createElement("div");
      el.className = "v8-keymap-key is-" + b.type + (b.id === self._selectedId ? " is-selected" : "");
      el.setAttribute("data-binding-id", b.id);
      el.setAttribute("data-type", b.type);
      el.setAttribute("data-kind", b.type);
      el.setAttribute("data-source", b.source);
      el.setAttribute("role", "button");
      el.setAttribute("tabindex", "0");
      el.setAttribute("aria-label", b.displayName || b.label);
      var size = Math.max(36, b.radius * 2);
      el.style.left = b.rel_x + "%";
      el.style.top = b.rel_y + "%";
      el.style.width = size + "px";
      el.style.height = size + "px";
      el.style.transform = "translate(-50%, -50%)";

      if (b.type === "radial_wheel") {
        var segs = b.action.segments || [];
        var start = b.action.angleDeg || 0;
        segs.forEach(function (seg, idx) {
          var chip = doc.createElement("span");
          chip.className = "v8-keymap-segment";
          chip.setAttribute("data-segment-index", String(idx));
          chip.textContent = seg.label;
          var angle = start + (idx / Math.max(1, segs.length)) * 360;
          chip.style.transform =
            "rotate(" + angle + "deg) translateY(-" + Math.round(b.radius * 0.62) + "px) rotate(-" + angle + "deg)";
          el.appendChild(chip);
        });
      }
      if (b.type === "direction_swipehold") {
        var dirs = (b.extra && b.extra.directions) || {};
        ["up", "left", "down", "right"].forEach(function (dir) {
          var arrow = doc.createElement("span");
          arrow.className = "v8-keymap-pad-dir is-" + dir;
          arrow.setAttribute("data-direction", dir);
          arrow.textContent = dirs[dir] || dir;
          el.appendChild(arrow);
        });
        var knob = doc.createElement("div");
        knob.className = "v8-keymap-knob";
        knob.setAttribute("data-knob", "");
        el.appendChild(knob);
      }
      if (b.type === "directional_mouse_scroll") {
        var stickKnob = doc.createElement("div");
        stickKnob.className = "v8-keymap-knob";
        stickKnob.setAttribute("data-knob", "");
        el.appendChild(stickKnob);
      }
      if (b.type === "macro_sequence") {
        var badge = doc.createElement("span");
        badge.className = "v8-keymap-steps";
        badge.textContent = (b.action.steps || []).length + " steps";
        el.appendChild(badge);
      }
      var labelEl = doc.createElement("span");
      labelEl.className = "v8-keymap-key__label";
      labelEl.textContent = b.displayName || b.label;
      el.appendChild(labelEl);

      el.addEventListener("pointerdown", function (ev) { self._onKeyPointerDown(ev, b, el); });
      stage.appendChild(el);
    });
    this.renderList();
  }

  renderList() {
    if (!this.doc || !this.listEl) return;
    var doc = this.doc;
    var list = this.listEl;
    while (list.firstChild) list.removeChild(list.firstChild);
    this.bindings.forEach(function (b) {
      var row = doc.createElement("div");
      row.className = "v8-keymap-row";
      row.setAttribute("data-binding-id", b.id);
      row.setAttribute("data-type", b.type);
      row.textContent =
        (b.displayName || b.label) + " · " + b.type + " · " + b.rel_x + "%," + b.rel_y + "%";
      list.appendChild(row);
    });
  }

  show() {
    if (this.rootEl && this.rootEl.style) this.rootEl.style.display = "";
    if (this.rootEl && typeof this.rootEl.removeAttribute === "function") this.rootEl.removeAttribute("hidden");
    this.render();
  }

  hide() {
    if (this.rootEl && this.rootEl.style) this.rootEl.style.display = "none";
  }

  /* -------- pointer drag (interactive placement) -------- */

  _bindDocPointer() {
    if (!this.doc || typeof this.doc.addEventListener !== "function") return;
    var self = this;
    this._docPointerMove = function (ev) { self._onPointerMove(ev); };
    this._docPointerUp = function (ev) { self._onPointerUp(ev); };
    this.doc.addEventListener("pointermove", this._docPointerMove);
    this.doc.addEventListener("pointerup", this._docPointerUp);
    this.doc.addEventListener("pointercancel", this._docPointerUp);
  }

  _stageRect() {
    if (this.stageEl && typeof this.stageEl.getBoundingClientRect === "function") {
      try {
        var r = this.stageEl.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) return r;
      } catch (e) { /* fall through */ }
    }
    var view = this.doc && this.doc.defaultView;
    var w = (view && view.innerWidth) || 1000;
    var h = (view && view.innerHeight) || 700;
    return { left: 0, top: 0, width: w, height: h };
  }

  _onKeyPointerDown(ev, binding, el) {
    if (this.destroyed) return;
    var isStick = binding.type === "direction_swipehold" || binding.type === "directional_mouse_scroll";
    this._drag = {
      bindingId: binding.id,
      mode: isStick ? "stick" : "move",
      pointerId: ev && ev.pointerId !== undefined ? ev.pointerId : 1,
      startX: ev && Number.isFinite(ev.clientX) ? ev.clientX : 0,
      startY: ev && Number.isFinite(ev.clientY) ? ev.clientY : 0,
      moved: false,
      el: el,
    };
    this.selectBinding(binding.id);
    if (el && typeof el.setPointerCapture === "function" && ev && ev.pointerId !== undefined) {
      try { el.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    }
    if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
  }

  _onPointerMove(ev) {
    if (this.destroyed || !this._drag || !ev) return;
    var binding = this._find(this._drag.bindingId);
    if (!binding) return;
    var cx = Number.isFinite(ev.clientX) ? ev.clientX : 0;
    var cy = Number.isFinite(ev.clientY) ? ev.clientY : 0;
    if (Math.abs(cx - this._drag.startX) + Math.abs(cy - this._drag.startY) > 3) this._drag.moved = true;
    var rect = this._stageRect();
    if (this._drag.mode === "stick") {
      var centerX = rect.left + (binding.rel_x / 100) * rect.width;
      var centerY = rect.top + (binding.rel_y / 100) * rect.height;
      var range = Math.max(24, binding.radius);
      var dx = clampNum((cx - centerX) / range, -1, 1, 0);
      var dy = clampNum((cy - centerY) / range, -1, 1, 0);
      binding._vector = { x: dx, y: dy };
      var knob = this._drag.el && this._drag.el.querySelector ? this._drag.el.querySelector("[data-knob]") : null;
      if (knob && knob.style) {
        knob.style.transform = "translate(" + Math.round(dx * binding.radius * 0.45) + "px," +
          Math.round(dy * binding.radius * 0.45) + "px)";
      }
      this._drag.lastVector = { x: dx, y: dy };
    } else {
      if (!(binding.extra && binding.extra.press_can_be_dragged === false)) {
        var relX = ((cx - rect.left) / rect.width) * 100;
        var relY = ((cy - rect.top) / rect.height) * 100;
        binding.rel_x = round2(clampNum(relX, 0, 100, binding.rel_x));
        binding.rel_y = round2(clampNum(relY, 0, 100, binding.rel_y));
        this._positionEl(binding);
        this.renderList();
      }
    }
  }

  _onPointerUp(ev) {
    if (this.destroyed || !this._drag) return;
    var drag = this._drag;
    this._drag = null;
    var binding = this._find(drag.bindingId);
    if (!binding) return;
    if (drag.mode === "stick") {
      var vec = drag.lastVector || binding._vector || { x: 0, y: -1 };
      var knob = drag.el && drag.el.querySelector ? drag.el.querySelector("[data-knob]") : null;
      if (knob && knob.style) knob.style.transform = "";
      this.pressBinding(binding.id, { x: vec.x, y: vec.y });
      binding._vector = { x: 0, y: 0 };
    } else {
      this._saveDraft();
      this._emitChange("binding.move", { bindingId: binding.id });
      if (!drag.moved) this.pressBinding(binding.id);
    }
  }

  destroy() {
    this.destroyed = true;
    this._drag = null;
    if (this.doc && typeof this.doc.removeEventListener === "function") {
      if (this._docPointerMove) this.doc.removeEventListener("pointermove", this._docPointerMove);
      if (this._docPointerUp) {
        this.doc.removeEventListener("pointerup", this._docPointerUp);
        this.doc.removeEventListener("pointercancel", this._docPointerUp);
      }
    }
    if (this.stageEl) {
      while (this.stageEl.firstChild) this.stageEl.removeChild(this.stageEl.firstChild);
    }
    if (this.listEl) {
      while (this.listEl.firstChild) this.listEl.removeChild(this.listEl.firstChild);
    }
  }
}

KeymapStudioV2.PRESETS = KEYMAP_PRESETS;
KeymapStudioV2.CONTROL_TYPES = KEYMAP_CONTROL_TYPES;
KeymapStudioV2.SHARE_PREFIX = KEYMAP_SHARE_PREFIX;
KeymapStudioV2.encodeShareCode = encodeShareCode;
KeymapStudioV2.decodeShareCode = decodeShareCode;
KeymapStudioV2.normalizeBinding = normalizeKeymapBinding;
KeymapStudioV2.create = function (opts) { return new KeymapStudioV2(opts); };

function createKeymapStudioV2(opts) { return new KeymapStudioV2(opts); }

var _keymapApi = {
  KeymapStudioV2: KeymapStudioV2,
  PRESETS: KEYMAP_PRESETS,
  CONTROL_TYPES: KEYMAP_CONTROL_TYPES,
  SHARE_PREFIX: KEYMAP_SHARE_PREFIX,
  encodeShareCode: encodeShareCode,
  decodeShareCode: decodeShareCode,
  normalizeBinding: normalizeKeymapBinding,
  createKeymapStudioV2: createKeymapStudioV2,
};

KeymapStudioV2.KeymapStudioV2 = KeymapStudioV2;

try {
  var _root = rootObj();
  _root.YoYoKeymapStudioV8 = KeymapStudioV2;
  _root.YoYoKeymapV8 = _keymapApi;
} catch (e) { /* non-browser host — ES module exports above are the surface */ }



export { KeymapStudioV2, KEYMAP_CONTROL_TYPES, KEYMAP_PRESETS, KEYMAP_SHARE_PREFIX, normalizeKeymapBinding, encodeShareCode, decodeShareCode, createKeymapStudioV2 };
export default _keymapApi;
