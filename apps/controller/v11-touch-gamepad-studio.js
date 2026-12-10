/**
 * YoYoRemote v11 — Touch Gamepad Studio + Stylus/Pen Bridge
 * (window.YoYoTouchGamepadStudioV11 — classic browser script, zero modules)
 *
 * TouchGamepadStudioV11: translucent Mobile/Touch Virtual Gamepad and
 * Custom Keymap Overlay (双虚拟摇杆 + 八向 D-Pad + ABXY/L1R1/L2R2/Start/
 * Select + custom single/combo/macro VK buttons), Live Drag-and-Drop
 * Layout Editor (% normalized coords), 5 built-in presets, VKPlan
 * JSON import/export (UU-compatible envelope, evidence 08 §3.8) and a
 * Cloud Sync Envelope (keymap.vkplan.sync).
 *
 * StylusPenInputBridgeV11: a true pen wire path surplus to UU Remote
 * (which has no pen protocol at all, evidence 03 §4): pointer events
 * with pointerType "pen" become normalized input.pen events carrying
 * pressure (0..1 + 0..8192), tiltX/tiltY, twist, tip/barrel/eraser
 * buttons and hover, plus a simulated-pen helper for tests/headless.
 *
 * Programmatic surface (headless-safe; DOM rendering is optional):
 *   studio = new TouchGamepadStudioV11({ roomId, preset, onEvent })
 *   studio.setStick('left', dx, dy)          // radial deadzone, -1..1
 *   studio.stickPointerDown/Move/Up(side, nx, ny)  // floating origin opt
 *   studio.setDpadVector(dx, dy)             // 8-way, diagonals included
 *   studio.pressButton('A'); studio.setTrigger('L2', 0.7)
 *   studio.pressCustomButton(id)             // macro/lock/kseq dispatch
 *   studio.setEditMode(true); studio.dragControl(id, xPct, yPct)
 *   studio.setOpacity(0.5); studio.resizeControl(id, radiusPct)
 *   studio.applyPreset('fps_touch')
 *   plan = studio.exportPlan(); studio.importPlan(plan); studio.syncToCloud()
 *   pen = new StylusPenInputBridgeV11({ onEvent }); pen.attach(canvas)
 *   pen.simulatePen({ phase: 'down', x: .5, y: .5, pressure: .25 })
 */
(function (global) {
  "use strict";

  var VERSION = "11.0.0";
  var DEFAULT_DEADZONE = 0.15;
  var DEFAULT_OPACITY = 0.85;
  var DEFAULT_DPAD_THRESHOLD = 0.35;
  var CANONICAL_BUTTONS = ["A", "B", "X", "Y", "L1", "R1", "L2", "R2", "START", "SELECT", "L3", "R3"];
  var DPAD_LABELS = { up: "DPAD_UP", down: "DPAD_DOWN", left: "DPAD_LEFT", right: "DPAD_RIGHT" };
  var DPAD_ORDER = ["up", "down", "left", "right"];

  /* ------------------------------------------------------------------ */
  /* Small pure helpers                                                  */
  /* ------------------------------------------------------------------ */

  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function round4(v) { return Math.round(v * 10000) / 10000; }
  function round2(v) { return Math.round(v * 100) / 100; }
  function deepCopy(v) {
    if (v === undefined) return undefined;
    return JSON.parse(JSON.stringify(v));
  }
  function isPlainObject(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function fnv1aHex(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    var hex = h.toString(16);
    while (hex.length < 8) hex = "0" + hex;
    return hex;
  }

  /** Radial deadzone: inside -> [0,0]; outside -> rescaled (full stays 1). */
  function applyRadialDeadzone(x, y, deadzone) {
    var dz = clamp(isNum(deadzone) ? deadzone : 0, 0, 0.95);
    var nx = isNum(x) ? x : 0;
    var ny = isNum(y) ? y : 0;
    var mag = Math.sqrt(nx * nx + ny * ny);
    if (!(mag > 0) || mag <= dz) return [0, 0];
    var scaled = Math.min(1, (mag - dz) / (1 - dz));
    var k = scaled / mag;
    return [round4(nx * k), round4(ny * k)];
  }

  /** 8-way D-Pad from a vector (y down = screen coords). Opposites cancel. */
  function computeDpad(dx, dy, threshold) {
    var t = clamp(isNum(threshold) ? threshold : DEFAULT_DPAD_THRESHOLD, 0, 0.95);
    var x = isNum(dx) ? dx : 0;
    var y = isNum(dy) ? dy : 0;
    var flags = { up: y < -t, down: y > t, left: x < -t, right: x > t };
    return dpadDescribe(flags);
  }
  function dpadDescribe(flags) {
    var pressed = [];
    for (var i = 0; i < DPAD_ORDER.length; i++) {
      if (flags[DPAD_ORDER[i]]) pressed.push(DPAD_LABELS[DPAD_ORDER[i]]);
    }
    var direction = "neutral";
    if (flags.up && flags.left) direction = "up-left";
    else if (flags.up && flags.right) direction = "up-right";
    else if (flags.down && flags.left) direction = "down-left";
    else if (flags.down && flags.right) direction = "down-right";
    else if (flags.up) direction = "up";
    else if (flags.down) direction = "down";
    else if (flags.left) direction = "left";
    else if (flags.right) direction = "right";
    return {
      up: !!flags.up, down: !!flags.down, left: !!flags.left, right: !!flags.right,
      pressed: pressed, combo: pressed.join("+"), direction: direction,
    };
  }
  function dpadTokenToDir(tok) {
    if (typeof tok !== "string") return null;
    var t = tok.toUpperCase().replace(/^DPAD_/, "").replace(/^BUTTON_/, "");
    var map = {
      UP: "up", NORTH: "up", DOWN: "down", SOUTH: "down",
      LEFT: "left", WEST: "left", RIGHT: "right", EAST: "right",
    };
    return map[t] || null;
  }

  function normalizeButtonName(input) {
    if (typeof input !== "string") return null;
    var t = input.trim().toUpperCase();
    t = t.replace(/^(BUTTON|BTN|PAD|TRIGGER|TRG)_/, "");
    var map = {
      A: "A", SOUTH: "A", CROSS: "A", B: "B", EAST: "B", CIRCLE: "B",
      X: "X", WEST: "X", SQUARE: "X", Y: "Y", NORTH: "Y", TRIANGLE: "Y",
      L1: "L1", LB: "L1", R1: "R1", RB: "R1", L2: "L2", LT: "L2", R2: "R2", RT: "R2",
      START: "START", MENU: "START", OPTIONS: "START",
      SELECT: "SELECT", BACK: "SELECT", CREATE: "SELECT", SHARE: "SELECT", VIEW: "SELECT",
      L3: "L3", R3: "R3",
    };
    return map[t] || null;
  }
  function normalizeSide(side) {
    if (typeof side !== "string") return null;
    var t = side.trim().toLowerCase().replace(/_stick$/, "").replace(/stick$/, "");
    if (t === "left" || t === "l") return "left";
    if (t === "right" || t === "r") return "right";
    return null;
  }
  function normalizeComboLabel(label) {
    if (typeof label !== "string") return "";
    return label.split("+").map(function (s) { return s.trim().toUpperCase(); }).filter(Boolean).join("+");
  }
  function comboKeys(label) {
    var c = normalizeComboLabel(label);
    return c ? c.split("+") : [];
  }

  /** Normalize one authored macro step to {action, key?, keys?, delayMs?}. */
  function normalizeMacroStep(step) {
    if (typeof step === "string") {
      var wait = /^wait(?:\s*[:=]\s*(\d+))?$/i.exec(step.trim());
      if (wait) return { action: "wait", delayMs: wait[1] ? parseInt(wait[1], 10) : 0 };
      return { action: "press", key: step.trim().toUpperCase(), keys: comboKeys(step) };
    }
    if (!isPlainObject(step)) return null;
    var action = String(step.action || step.type || "press").toLowerCase();
    if (action === "delay") action = "wait";
    if (action === "down" || action === "keydown") action = "press";
    if (action === "up" || action === "keyup") action = "release";
    var delayMs = 0;
    if (isNum(step.delayMs)) delayMs = step.delayMs;
    else if (isNum(step.ms)) delayMs = step.ms;
    else if (isNum(step.delay)) delayMs = step.delay;
    if (action === "wait") return { action: "wait", delayMs: Math.max(0, delayMs) };
    var keys = [];
    if (Array.isArray(step.keys)) keys = step.keys.map(function (k) { return String(k).toUpperCase(); });
    else if (typeof step.key === "string") keys = comboKeys(step.key);
    else if (typeof step.label === "string") keys = comboKeys(step.label);
    var out = { action: action, keys: keys, delayMs: Math.max(0, delayMs) };
    if (keys.length === 1) out.key = keys[0];
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Preset construction                                                 */
  /* ------------------------------------------------------------------ */

  function stickSpec(id, side, displayName, x, y, r) {
    return { id: id, kind: "stick", side: side, type: "analog_stick", label: side === "right" ? "RIGHT_STICK" : "LEFT_STICK", displayName: displayName, relX: x, relY: y, radius: r };
  }
  function dpadSpec(x, y, r) {
    return { id: "dpad", kind: "dpad", type: "dpad", label: "DPAD", displayName: "D-Pad", relX: x, relY: y, radius: r };
  }
  function faceSpecs(centerX, centerY, spread, r, labels) {
    // labels: {A,B,X,Y} label strings; display = canonical letter.
    return [
      { id: "btn_a", kind: "button", button: "A", type: "single_key", label: labels.A, displayName: "A", relX: centerX, relY: centerY + spread, radius: r },
      { id: "btn_b", kind: "button", button: "B", type: "single_key", label: labels.B, displayName: "B", relX: centerX + spread, relY: centerY, radius: r },
      { id: "btn_x", kind: "button", button: "X", type: "single_key", label: labels.X, displayName: "X", relX: centerX - spread, relY: centerY, radius: r },
      { id: "btn_y", kind: "button", button: "Y", type: "single_key", label: labels.Y, displayName: "Y", relX: centerX, relY: centerY - spread, radius: r },
    ];
  }
  function shoulderSpecs(l1x, r1x, l2x, r2x, y1, y2, r) {
    return [
      { id: "btn_l1", kind: "button", button: "L1", type: "single_key", label: "BUTTON_L1", displayName: "L1", relX: l1x, relY: y1, radius: r },
      { id: "btn_r1", kind: "button", button: "R1", type: "single_key", label: "BUTTON_R1", displayName: "R1", relX: r1x, relY: y1, radius: r },
      { id: "trig_l2", kind: "trigger", button: "L2", type: "analog_trigger", label: "TRIGGER_L2", displayName: "L2", relX: l2x, relY: y2, radius: r + 1 },
      { id: "trig_r2", kind: "trigger", button: "R2", type: "analog_trigger", label: "TRIGGER_R2", displayName: "R2", relX: r2x, relY: y2, radius: r + 1 },
    ];
  }
  function systemSpecs(cx, y, r, startLabel, selectLabel) {
    return [
      { id: "btn_select", kind: "button", button: "SELECT", type: "single_key", label: selectLabel || "BUTTON_SELECT", displayName: "Select", relX: cx - 6, relY: y, radius: r },
      { id: "btn_start", kind: "button", button: "START", type: "single_key", label: startLabel || "BUTTON_START", displayName: "Start", relX: cx + 6, relY: y, radius: r },
    ];
  }
  function customSpec(id, label, displayName, x, y, r, binding) {
    var type = "single_key";
    if (binding && Array.isArray(binding.macroSteps) && binding.macroSteps.length) type = "macro_sequence";
    else if (binding && Array.isArray(binding.keys) && binding.keys.length > 1) type = "combined_key";
    return { id: id, kind: "custom", type: type, label: label, displayName: displayName, relX: x, relY: y, radius: r, binding: binding || {} };
  }

  var XBOX_LABELS = { A: "BUTTON_A", B: "BUTTON_B", X: "BUTTON_X", Y: "BUTTON_Y" };
  var PS5_LABELS = { A: "CROSS", B: "CIRCLE", X: "SQUARE", Y: "TRIANGLE" };

  function buildPreset(name) {
    if (name === "xbox") {
      return {
        name: "xbox", displayName: "Xbox", opacity: 0.85, deadzone: 0.15, floatingOrigin: false, sizeScale: 1,
        controls: [].concat(
          [stickSpec("stick_left", "left", "Left Stick", 16, 76, 11),
           stickSpec("stick_right", "right", "Right Stick", 40, 82, 11),
           dpadSpec(30, 56, 9)],
          faceSpecs(84, 48, 12, 6.5, XBOX_LABELS),
          shoulderSpecs(18, 82, 18, 82, 15, 27, 6),
          systemSpecs(50, 18, 5)
        ),
      };
    }
    if (name === "ps5") {
      return {
        name: "ps5", displayName: "PS5 DualSense", opacity: 0.8, deadzone: 0.15, floatingOrigin: true, sizeScale: 1,
        controls: [].concat(
          [stickSpec("stick_left", "left", "Left Stick", 22, 80, 11),
           stickSpec("stick_right", "right", "Right Stick", 78, 80, 11),
           dpadSpec(16, 50, 9),
           customSpec("custom_touchpad", "MOUSE_PRIMARY", "Touchpad", 50, 32, 8, { keys: ["MOUSE_PRIMARY"] })],
          faceSpecs(86, 50, 12, 6.5, PS5_LABELS),
          shoulderSpecs(14, 86, 14, 86, 14, 26, 7),
          systemSpecs(50, 18, 5, "OPTIONS", "CREATE")
        ),
      };
    }
    if (name === "fps_touch") {
      return {
        name: "fps_touch", displayName: "FPS Touch", opacity: 0.9, deadzone: 0.12, floatingOrigin: true, sizeScale: 1,
        controls: [].concat(
          [stickSpec("stick_left", "left", "Move Stick", 16, 74, 12),
           stickSpec("stick_right", "right", "Aim Stick", 72, 68, 10),
           dpadSpec(32, 46, 8),
           customSpec("custom_fire", "MOUSE_PRIMARY", "FIRE", 88, 60, 8, {
             keys: ["MOUSE_PRIMARY"], isMacroReplace: true,
             macroSteps: [
               { action: "press", key: "MOUSE_PRIMARY" },
               { action: "wait", delayMs: 90 },
               { action: "release", key: "MOUSE_PRIMARY" },
             ],
           }),
           customSpec("custom_jump", "SPACE", "Jump", 64, 76, 6.5, { keys: ["SPACE"] }),
           customSpec("custom_crouch", "CTRL+SHIFT+C", "Crouch", 56, 88, 6.5, { keys: ["CTRL_LEFT", "SHIFT_LEFT", "C"] })],
          faceSpecs(84, 30, 10, 5.5, XBOX_LABELS),
          shoulderSpecs(14, 86, 14, 86, 14, 26, 6),
          systemSpecs(50, 16, 5)
        ),
      };
    }
    if (name === "moba_touch") {
      return {
        name: "moba_touch", displayName: "MOBA Touch", opacity: 0.92, deadzone: 0.18, floatingOrigin: true, sizeScale: 1,
        controls: [].concat(
          [stickSpec("stick_left", "left", "Move Stick", 15, 78, 11),
           stickSpec("stick_right", "right", "Camera Stick", 68, 82, 10),
           dpadSpec(30, 52, 8),
           customSpec("custom_skill_q", "Q", "Q", 80, 28, 7, { keys: ["Q"] }),
           customSpec("custom_skill_w", "W", "W", 90, 40, 7, { keys: ["W"] }),
           customSpec("custom_skill_e", "E", "E", 80, 52, 7, { keys: ["E"], pressAndLock: false }),
           customSpec("custom_skill_r", "CTRL+R", "R Combo", 90, 64, 7.5, {
             keys: ["CTRL_LEFT", "R"], isMacroReplace: false,
             macroSteps: [
               { action: "press", key: "R" },
               { action: "wait", delayMs: 120 },
               { action: "press", key: "F" },
               { action: "release", key: "R" },
             ],
           }),
           customSpec("custom_recall", "B", "Recall", 50, 90, 6.5, { keys: ["B"], pressAndLock: true })],
          faceSpecs(58, 34, 10, 5.5, XBOX_LABELS),
          shoulderSpecs(12, 88, 12, 88, 12, 24, 6),
          systemSpecs(50, 14, 5)
        ),
      };
    }
    if (name === "rpg_touch") {
      return {
        name: "rpg_touch", displayName: "RPG Touch", opacity: 0.88, deadzone: 0.15, floatingOrigin: false, sizeScale: 1,
        controls: [].concat(
          [stickSpec("stick_left", "left", "Left Stick", 16, 76, 11),
           stickSpec("stick_right", "right", "Right Stick", 84, 76, 11),
           dpadSpec(30, 54, 9),
           customSpec("custom_hot1", "1", "1", 38, 90, 6, { keys: ["1"] }),
           customSpec("custom_hot2", "2", "2", 46, 90, 6, { keys: ["2"] }),
           customSpec("custom_hot3", "3", "3", 54, 90, 6, { keys: ["3"] }),
           customSpec("custom_hot4", "4", "4", 62, 90, 6, { keys: ["4"] }),
           customSpec("custom_combo", "J+K+L", "Combo", 88, 58, 8, {
             keys: ["J", "K", "L"], isMacroReplace: true,
             macroSteps: [
               { action: "press", key: "J" },
               { action: "wait", delayMs: 120 },
               { action: "release", key: "J" },
               { action: "press", key: "K" },
               { action: "wait", delayMs: 120 },
               { action: "release", key: "K" },
               { action: "press", key: "L" },
               { action: "wait", delayMs: 120 },
               { action: "release", key: "L" },
             ],
           }),
           customSpec("custom_heal", "Q", "Heal", 12, 38, 7, { keys: ["Q"], pressAndLock: true })],
          faceSpecs(78, 42, 12, 6.5, XBOX_LABELS),
          shoulderSpecs(16, 84, 16, 84, 14, 26, 6),
          systemSpecs(50, 16, 5)
        ),
      };
    }
    return null;
  }
  var PRESET_NAMES = ["xbox", "ps5", "fps_touch", "moba_touch", "rpg_touch"];
  var PRESETS = {};
  PRESET_NAMES.forEach(function (n) {
    var p = buildPreset(n);
    PRESETS[n] = { name: p.name, displayName: p.displayName, opacity: p.opacity, deadzone: p.deadzone, floatingOrigin: p.floatingOrigin, sizeScale: p.sizeScale, controlCount: p.controls.length };
  });

  /* ------------------------------------------------------------------ */
  /* Control normalization (spec <-> VKPlan entry)                      */
  /* ------------------------------------------------------------------ */

  function normalizeControl(raw, index) {
    if (!isPlainObject(raw)) throw new TypeError("TouchGamepadStudioV11: control spec must be an object");
    var kind = raw.kind || raw.studioKind || "custom";
    if (["stick", "dpad", "button", "trigger", "custom"].indexOf(kind) < 0) kind = "custom";
    var typeByKind = { stick: "analog_stick", dpad: "dpad", button: "single_key", trigger: "analog_trigger", custom: "single_key" };
    var binding = isPlainObject(raw.binding) ? deepCopy(raw.binding) : {};
    if (Array.isArray(raw.keys) && !binding.keys) binding.keys = raw.keys.slice();
    if (Array.isArray(raw.macro) && !binding.macroSteps) binding.macroSteps = raw.macro.slice();
    if (Array.isArray(raw.macroSteps) && !binding.macroSteps) binding.macroSteps = raw.macroSteps.slice();
    if (raw.isMacroReplace !== undefined && binding.isMacroReplace === undefined) binding.isMacroReplace = !!raw.isMacroReplace;
    if (raw.pressAndLock !== undefined && binding.pressAndLock === undefined) binding.pressAndLock = !!raw.pressAndLock;
    if (Array.isArray(binding.macroSteps)) {
      binding.macroSteps = binding.macroSteps.map(normalizeMacroStep).filter(Boolean);
    }
    if (!Array.isArray(binding.keys) || !binding.keys.length) {
      binding.keys = comboKeys(raw.label || "");
    }
    var ctl = {
      id: String(raw.id || ("custom_" + ((index || 0) + 1))),
      kind: kind,
      type: typeof raw.type === "string" && raw.type ? raw.type : typeByKind[kind],
      label: typeof raw.label === "string" && raw.label ? raw.label : (binding.keys.join("+") || ctlIdLabel()),
      displayName: typeof raw.displayName === "string" && raw.displayName ? raw.displayName
        : (typeof raw.display_name === "string" && raw.display_name ? raw.display_name : String(raw.id || "Btn")),
      description: typeof raw.description === "string" ? raw.description : "",
      relX: clamp(isNum(raw.relX) ? raw.relX : 50, 0, 100),
      relY: clamp(isNum(raw.relY) ? raw.relY : 50, 0, 100),
      radius: clamp(isNum(raw.radius) ? raw.radius : 6, 1, 100),
      visible: raw.visible !== false,
      binding: binding,
      extra: isPlainObject(raw.extra) ? deepCopy(raw.extra) : {},
    };
    function ctlIdLabel() { return String(raw.id || "custom").toUpperCase(); }
    if (kind === "stick") ctl.side = normalizeSide(raw.side) || (/right/i.test(ctl.label) ? "right" : "left");
    if (raw.button !== undefined) {
      var b = normalizeButtonName(String(raw.button));
      if (b) ctl.button = b;
    }
    if (ctl.kind === "button" && !ctl.button) ctl.button = normalizeButtonName(ctl.label);
    if (ctl.kind === "trigger" && !ctl.button) ctl.button = normalizeButtonName(ctl.label);
    ctl.relX = round2(ctl.relX); ctl.relY = round2(ctl.relY); ctl.radius = round2(ctl.radius);
    return ctl;
  }

  function controlToVKEntry(ctl) {
    var extra = deepCopy(ctl.extra || {});
    extra.studioKind = ctl.kind;
    extra.studioId = ctl.id;
    if (ctl.kind === "stick") extra.side = ctl.side;
    if (ctl.button) extra.button = ctl.button;
    if (ctl.kind === "custom") {
      extra.press_and_lock = !!ctl.binding.pressAndLock;
      extra.pressAndLock = !!ctl.binding.pressAndLock;
      extra.is_macro_replace = !!ctl.binding.isMacroReplace;
      extra.isMacroReplace = !!ctl.binding.isMacroReplace;
      if (Array.isArray(ctl.binding.keys) && ctl.binding.keys.length) extra.keys = ctl.binding.keys.slice();
      if (Array.isArray(ctl.binding.macroSteps) && ctl.binding.macroSteps.length) extra.macro = deepCopy(ctl.binding.macroSteps);
      if (extra.press_can_be_dragged === undefined) extra.press_can_be_dragged = true;
    }
    return {
      type: ctl.type,
      label: ctl.label,
      display_name: ctl.displayName,
      description: ctl.description || "",
      icon: {
        position: { layout: "global", rel_x: round2(ctl.relX), rel_y: round2(ctl.relY) },
        radius: round2(ctl.radius),
        visibility: ctl.visible !== false,
      },
      extra: extra,
    };
  }

  function validatePlanObject(plan) {
    if (!isPlainObject(plan)) throw new TypeError("VKPlan: plan must be an object (or a JSON string of one)");
    var info = plan.config_info === undefined ? {} : plan.config_info;
    if (!isPlainObject(info)) throw new TypeError("VKPlan: config_info must be an object");
    if (info.name !== undefined && typeof info.name !== "string") throw new TypeError("VKPlan: config_info.name must be a string");
    var keys = plan.virtual_keys;
    if (!Array.isArray(keys)) throw new TypeError("VKPlan: virtual_keys must be an array");
    if (!keys.length) throw new TypeError("VKPlan: virtual_keys must not be empty");
    if (keys.length > 512) throw new TypeError("VKPlan: virtual_keys exceeds 512 entries");
    var controls = [];
    var usedIds = new Set();
    keys.forEach(function (entry, idx) {
      controls.push(controlFromVKEntry(entry, idx, usedIds));
    });
    return { info: info, controls: controls };
  }

  function controlFromVKEntry(entry, index, usedIds) {
    if (!isPlainObject(entry)) throw new TypeError("VKPlan: virtual_keys[" + index + "] must be an object");
    if (typeof entry.type !== "string" || !entry.type) throw new TypeError("VKPlan: virtual_keys[" + index + "].type must be a non-empty string");
    if (typeof entry.label !== "string" || !entry.label) throw new TypeError("VKPlan: virtual_keys[" + index + "].label must be a non-empty string");
    if (entry.display_name !== undefined && typeof entry.display_name !== "string") throw new TypeError("VKPlan: virtual_keys[" + index + "].display_name must be a string");
    if (entry.extra !== undefined && !isPlainObject(entry.extra)) throw new TypeError("VKPlan: virtual_keys[" + index + "].extra must be an object");
    var icon = entry.icon === undefined ? {} : entry.icon;
    if (!isPlainObject(icon)) throw new TypeError("VKPlan: virtual_keys[" + index + "].icon must be an object");
    var pos = icon.position === undefined ? {} : icon.position;
    if (!isPlainObject(pos)) throw new TypeError("VKPlan: virtual_keys[" + index + "].icon.position must be an object");
    var relX = pos.rel_x === undefined ? 50 : pos.rel_x;
    var relY = pos.rel_y === undefined ? 50 : pos.rel_y;
    if (!isNum(relX) || relX < 0 || relX > 100) throw new TypeError("VKPlan: virtual_keys[" + index + "].icon.position.rel_x must be a number in 0..100");
    if (!isNum(relY) || relY < 0 || relY > 100) throw new TypeError("VKPlan: virtual_keys[" + index + "].icon.position.rel_y must be a number in 0..100");
    var radius = icon.radius === undefined ? 18 : icon.radius;
    if (!isNum(radius) || radius <= 0 || radius > 100) throw new TypeError("VKPlan: virtual_keys[" + index + "].icon.radius must be a number in (0,100]");

    var extra = isPlainObject(entry.extra) ? deepCopy(entry.extra) : {};
    var upper = entry.label.toUpperCase();
    var kind = "custom";
    var studioKind = extra.studioKind || extra.studio_kind;
    if (studioKind === "stick" || entry.type === "analog_stick" || /STICK/.test(upper)) kind = "stick";
    else if (studioKind === "dpad" || entry.type === "dpad" || upper.indexOf("DPAD") === 0) kind = "dpad";
    else if (studioKind === "trigger" || entry.type === "analog_trigger" || /^TRIGGER_/.test(upper)) kind = "trigger";
    else if (studioKind === "button" || /^BUTTON_/.test(upper) || ["CROSS", "CIRCLE", "SQUARE", "TRIANGLE", "OPTIONS", "CREATE"].indexOf(upper) >= 0 || normalizeButtonName(upper) !== null) kind = "button";

    var side = null;
    if (kind === "stick") side = normalizeSide(extra.side) || (/RIGHT/.test(upper) ? "right" : "left");
    var id = typeof extra.studioId === "string" && extra.studioId ? extra.studioId
      : kind === "stick" ? (side === "right" ? "stick_right" : "stick_left")
      : kind === "dpad" ? "dpad"
      : kind === "button" || kind === "trigger" ? "btn_" + (normalizeButtonName(upper) || entry.label.toLowerCase()).toLowerCase()
      : "custom_" + (index + 1);
    var baseId = id;
    var n = 2;
    while (usedIds && usedIds.has(id)) { id = baseId + "_" + n; n++; }
    if (usedIds) usedIds.add(id);

    var binding = {};
    if (kind === "custom") {
      var macroRaw = extra.macro || extra.macro_steps || extra.macroSteps || extra.kseq || extra.steps;
      binding = {
        keys: Array.isArray(extra.keys) && extra.keys.length ? extra.keys.map(function (k) { return String(k).toUpperCase(); }) : comboKeys(entry.label),
        pressAndLock: !!(extra.press_and_lock || extra.pressAndLock),
        isMacroReplace: !!(extra.is_macro_replace || extra.isMacroReplace),
      };
      if (Array.isArray(macroRaw) && macroRaw.length) binding.macroSteps = macroRaw;
      if (entry.type === "macro_sequence" && !binding.macroSteps) binding.macroSteps = [];
    }
    var cleanExtra = deepCopy(extra);
    delete cleanExtra.studioKind; delete cleanExtra.studio_kind; delete cleanExtra.studioId;
    delete cleanExtra.side; delete cleanExtra.button;
    delete cleanExtra.press_and_lock; delete cleanExtra.pressAndLock;
    delete cleanExtra.is_macro_replace; delete cleanExtra.isMacroReplace;
    delete cleanExtra.keys; delete cleanExtra.macro; delete cleanExtra.macro_steps; delete cleanExtra.macroSteps; delete cleanExtra.kseq; delete cleanExtra.steps;

    return normalizeControl({
      id: id, kind: kind, type: entry.type, label: entry.label,
      displayName: entry.display_name || entry.label, description: entry.description || "",
      relX: relX, relY: relY, radius: radius, visible: icon.visibility !== false,
      side: side || undefined,
      button: extra.button || (kind === "button" || kind === "trigger" ? normalizeButtonName(entry.label) : undefined),
      binding: binding, extra: cleanExtra,
    }, index);
  }

  function unwrapPlan(input) {
    var plan = input;
    if (typeof input === "string") {
      try { plan = JSON.parse(input); }
      catch (e) { throw new TypeError("VKPlan: invalid JSON (" + (e && e.message) + ")"); }
    }
    if (Array.isArray(plan)) {
      if (!plan.length) throw new TypeError("VKPlan: plan array must not be empty");
      plan = plan[0];
    }
    if (isPlainObject(plan) && isPlainObject(plan.plan) && Array.isArray(plan.plan.virtual_keys)) plan = plan.plan;
    if (!isPlainObject(plan)) throw new TypeError("VKPlan: plan must be an object (or a JSON string of one)");
    return plan;
  }

  /* ------------------------------------------------------------------ */
  /* TouchGamepadStudioV11                                               */
  /* ------------------------------------------------------------------ */

  function TouchGamepadStudioV11(opts) {
    var o = isPlainObject(opts) ? opts : {};
    this.roomId = typeof o.roomId === "string" ? o.roomId : "room-1";
    this.now = typeof o.now === "function" ? o.now : function () { return Date.now(); };
    this._setTimeout = typeof o.setTimeoutFn === "function" ? o.setTimeoutFn
      : (typeof setTimeout === "function" ? function (fn, ms) { return setTimeout(fn, ms); } : function () { return 0; });
    this._clearTimeout = typeof o.clearTimeoutFn === "function" ? o.clearTimeoutFn
      : (typeof clearTimeout === "function" ? function (id) { clearTimeout(id); } : function () {});

    this.onEvent = typeof o.onEvent === "function" ? o.onEvent : null;
    this.onGamepadState = typeof o.onGamepadState === "function" ? o.onGamepadState : null;
    this.onStick = typeof o.onStick === "function" ? o.onStick : null;
    this.onDpad = typeof o.onDpad === "function" ? o.onDpad : null;
    this.onButton = typeof o.onButton === "function" ? o.onButton : null;
    this.onKey = typeof o.onKey === "function" ? o.onKey : null;
    this.onSync = typeof o.onSync === "function" ? (o.onSync || o.syncFn) : (typeof o.syncFn === "function" ? o.syncFn : null);

    this.floatingOrigin = !!o.floatingOrigin;
    this.editMode = false;
    this.sizeScale = clamp(isNum(o.sizeScale) ? o.sizeScale : 1, 0.5, 2);
    this.opacity = clamp(isNum(o.opacity) ? o.opacity : DEFAULT_OPACITY, 0.1, 1);
    this.deadzone = clamp(isNum(o.deadzone) ? o.deadzone : DEFAULT_DEADZONE, 0, 0.95);
    this.dpadThreshold = clamp(isNum(o.dpadThreshold) ? o.dpadThreshold : DEFAULT_DPAD_THRESHOLD, 0, 0.95);

    this._kseq = 0;
    this._seq = 0;
    this._macroTimers = new Map(); // controlId -> Set<timerId>
    this._locked = new Set();
    this._drag = null;
    this.selectedControlId = null;
    this.stats = { stickEvents: 0, dpadEvents: 0, buttonEvents: 0, keyEvents: 0, macroSteps: 0, layoutEvents: 0, syncs: 0, imports: 0, callbackErrors: 0 };
    this._lastSnapshotKey = "";

    var presetName = typeof o.preset === "string" ? o.preset : "xbox";
    var preset = buildPreset(presetName);
    if (!preset) throw new Error("TouchGamepadStudioV11: unknown preset \"" + presetName + "\" (valid: " + PRESET_NAMES.join(", ") + ")");
    this.presetName = preset.name;
    this.planName = typeof o.planName === "string" && o.planName ? o.planName : (preset.displayName + " Plan");
    if (o.floatingOrigin === undefined) this.floatingOrigin = preset.floatingOrigin;
    if (o.opacity === undefined) this.opacity = preset.opacity;
    if (o.deadzone === undefined) this.deadzone = preset.deadzone;
    if (o.sizeScale === undefined) this.sizeScale = preset.sizeScale;

    this.controls = preset.controls.map(function (c, i) { return normalizeControl(c, i); });
    if (Array.isArray(o.controls) && o.controls.length) {
      this.controls = o.controls.map(function (c, i) { return normalizeControl(c, i); });
    }
    this._resetTransient();

    this.rootEl = null;
    this._controlEls = new Map();
    this._knobEls = new Map();
    this._panelEl = null;
    this._destroyed = false;
  }

  TouchGamepadStudioV11.prototype._resetTransient = function () {
    this.sticks = {
      left: { x: 0, y: 0, rawX: 0, rawY: 0, magnitude: 0, angleDeg: 0, active: false, pointerId: null, originX: null, originY: null },
      right: { x: 0, y: 0, rawX: 0, rawY: 0, magnitude: 0, angleDeg: 0, active: false, pointerId: null, originX: null, originY: null },
    };
    this._buttons = {};
    for (var i = 0; i < CANONICAL_BUTTONS.length; i++) this._buttons[CANONICAL_BUTTONS[i]] = { pressed: false, value: 0 };
    this._dpad = { up: false, down: false, left: false, right: false };
    this._locked = new Set();
    this._lastSnapshotKey = "";
  };

  /* ---- event plumbing ---- */
  TouchGamepadStudioV11.prototype._call = function (fn, msg) {
    if (typeof fn !== "function") return;
    try { fn(msg); } catch (e) { this.stats.callbackErrors++; }
  };
  TouchGamepadStudioV11.prototype._emit = function (msg) {
    this._seq++;
    msg.v = 1;
    if (msg.seq === undefined) msg.seq = this._seq;
    if (msg.roomId === undefined) msg.roomId = this.roomId;
    if (msg.timestampMs === undefined) msg.timestampMs = this.now();
    this._call(this.onEvent, msg);
    return msg;
  };
  TouchGamepadStudioV11.prototype._snapshotKey = function () {
    var parts = [
      this.sticks.left.x, this.sticks.left.y, this.sticks.right.x, this.sticks.right.y,
    ];
    for (var i = 0; i < CANONICAL_BUTTONS.length; i++) {
      var b = this._buttons[CANONICAL_BUTTONS[i]];
      parts.push(b.pressed ? 1 : 0, round4(b.value));
    }
    parts.push(this._dpad.up ? 1 : 0, this._dpad.down ? 1 : 0, this._dpad.left ? 1 : 0, this._dpad.right ? 1 : 0);
    return parts.join(",");
  };
  /** Emit a full gamepad.state snapshot unless unchanged (when force=false). */
  TouchGamepadStudioV11.prototype._emitState = function (reason, force) {
    var key = this._snapshotKey();
    if (!force && key === this._lastSnapshotKey) return null;
    this._lastSnapshotKey = key;
    var state = this.getState();
    var msg = { type: "gamepad.state", reason: reason || "change" };
    for (var k in state) msg[k] = state[k];
    msg.type = "gamepad.state";
    this._emit(msg);
    this._call(this.onGamepadState, msg);
    this._syncDom();
    return msg;
  };

  /* ---- control lookup ---- */
  TouchGamepadStudioV11.prototype.getControl = function (idOrLabel) {
    var ctl = this._findControl(idOrLabel);
    return ctl ? deepCopy(ctl) : null;
  };
  TouchGamepadStudioV11.prototype.listControls = function () {
    return this.controls.map(function (c) { return deepCopy(c); });
  };
  TouchGamepadStudioV11.prototype._findControl = function (q) {
    if (!q) return null;
    if (isPlainObject(q)) q = q.id || q.label;
    if (typeof q !== "string") return null;
    var byId = null, byLabel = null;
    for (var i = 0; i < this.controls.length; i++) {
      var c = this.controls[i];
      if (c.id === q) byId = c;
      if (c.label === q || c.label.toUpperCase() === q.toUpperCase()) byLabel = c;
    }
    if (byId) return byId;
    if (byLabel) return byLabel;
    var btn = normalizeButtonName(q);
    if (btn) {
      for (var j = 0; j < this.controls.length; j++) {
        if (this.controls[j].button === btn) return this.controls[j];
      }
    }
    return null;
  };
  TouchGamepadStudioV11.prototype._uniqueId = function (base) {
    var ids = new Set(this.controls.map(function (c) { return c.id; }));
    if (!ids.has(base)) return base;
    var n = 2;
    while (ids.has(base + "_" + n)) n++;
    return base + "_" + n;
  };

  /* ---- thumbsticks ---- */
  TouchGamepadStudioV11.prototype.setDeadzone = function (d) {
    if (isNum(d)) this.deadzone = clamp(d, 0, 0.95);
    return this.deadzone;
  };
  TouchGamepadStudioV11.prototype.setFloatingOrigin = function (on) {
    this.floatingOrigin = !!on;
    return this.floatingOrigin;
  };
  TouchGamepadStudioV11.prototype.getStick = function (side) {
    var s = normalizeSide(side);
    if (!s) return null;
    var st = this.sticks[s];
    return {
      side: s, x: st.x, y: st.y, rawX: st.rawX, rawY: st.rawY,
      magnitude: st.magnitude, angleDeg: st.angleDeg, active: st.active,
      deadzone: this.deadzone, floatingOrigin: this.floatingOrigin,
      origin: st.originX === null ? null : { x: st.originX, y: st.originY },
    };
  };
  TouchGamepadStudioV11.prototype.getThumbstick = TouchGamepadStudioV11.prototype.getStick;

  /** Raw deflection (pre-deadzone, nominally -1..1) -> deadzoned axes. */
  TouchGamepadStudioV11.prototype.setStick = function (side, dx, dy) {
    var s = normalizeSide(side);
    if (!s) return null;
    var st = this.sticks[s];
    var rx = clamp(isNum(dx) ? dx : 0, -2, 2);
    var ry = clamp(isNum(dy) ? dy : 0, -2, 2);
    st.rawX = round4(rx); st.rawY = round4(ry);
    var applied = applyRadialDeadzone(rx, ry, this.deadzone);
    st.x = applied[0]; st.y = applied[1];
    st.magnitude = round4(Math.sqrt(st.x * st.x + st.y * st.y));
    st.angleDeg = st.magnitude === 0 ? 0 : round4(((Math.atan2(st.y, st.x) * 180) / Math.PI + 360) % 360);
    this.stats.stickEvents++;
    this._emitState("stick");
    this._call(this.onStick, { type: "gamepad.stick", side: s, x: st.x, y: st.y, magnitude: st.magnitude, angleDeg: st.angleDeg });
    return this.getStick(s);
  };
  TouchGamepadStudioV11.prototype.moveStick = TouchGamepadStudioV11.prototype.setStick;

  TouchGamepadStudioV11.prototype._stickCenter = function (side) {
    var id = side === "right" ? "stick_right" : "stick_left";
    var ctl = this._findControl(id);
    if (!ctl) return { x: side === "right" ? 0.75 : 0.25, y: 0.75 };
    return { x: ctl.relX / 100, y: ctl.relY / 100 };
  };
  TouchGamepadStudioV11.prototype._stickDeflection = function (side, nx, ny) {
    var st = this.sticks[side];
    var ctl = this._findControl(side === "right" ? "stick_right" : "stick_left");
    var radiusFrac = ((ctl ? ctl.radius : 11) * this.sizeScale) / 100 || 0.11;
    var ox = st.originX === null ? this._stickCenter(side).x : st.originX;
    var oy = st.originY === null ? this._stickCenter(side).y : st.originY;
    return { dx: (nx - ox) / radiusFrac, dy: (ny - oy) / radiusFrac };
  };
  TouchGamepadStudioV11.prototype.stickPointerDown = function (side, nx, ny, pointerId) {
    var s = normalizeSide(side);
    if (!s || !isNum(nx) || !isNum(ny)) return null;
    var st = this.sticks[s];
    st.active = true;
    st.pointerId = pointerId === undefined ? null : pointerId;
    if (this.floatingOrigin) { st.originX = nx; st.originY = ny; }
    else { var c = this._stickCenter(s); st.originX = c.x; st.originY = c.y; }
    var d = this._stickDeflection(s, nx, ny);
    return this.setStick(s, d.dx, d.dy);
  };
  TouchGamepadStudioV11.prototype.stickPointerMove = function (side, nx, ny) {
    var s = normalizeSide(side);
    if (!s || !isNum(nx) || !isNum(ny)) return null;
    var d = this._stickDeflection(s, nx, ny);
    return this.setStick(s, d.dx, d.dy);
  };
  TouchGamepadStudioV11.prototype.stickPointerUp = function (side) {
    var s = normalizeSide(side);
    if (!s) return null;
    var st = this.sticks[s];
    st.active = false; st.pointerId = null; st.originX = null; st.originY = null;
    return this.setStick(s, 0, 0);
  };
  TouchGamepadStudioV11.prototype.resetStick = function (side) { return this.stickPointerUp(side); };

  /* ---- D-Pad (8-way) ---- */
  TouchGamepadStudioV11.prototype.getDpad = function () { return dpadDescribe(this._dpad); };
  TouchGamepadStudioV11.prototype.getDpadState = TouchGamepadStudioV11.prototype.getDpad;
  TouchGamepadStudioV11.prototype._applyDpad = function (flags, reason) {
    var next = { up: !!flags.up, down: !!flags.down, left: !!flags.left, right: !!flags.right };
    var before = dpadDescribe(this._dpad).combo;
    this._dpad = next;
    var desc = dpadDescribe(next);
    if (desc.combo !== before) {
      this.stats.dpadEvents++;
      this._emitState("dpad");
      this._call(this.onDpad, { type: "gamepad.dpad", dpad: desc, combo: desc.combo, direction: desc.direction });
    }
    return desc;
  };
  TouchGamepadStudioV11.prototype.setDpad = function (partial) {
    if (Array.isArray(partial)) {
      var flags = { up: false, down: false, left: false, right: false };
      partial.forEach(function (tok) { var d = dpadTokenToDir(tok); if (d) flags[d] = true; });
      return this._applyDpad(flags, "dpad");
    }
    if (!isPlainObject(partial)) return this.getDpad();
    return this._applyDpad({
      up: !!partial.up, down: !!partial.down, left: !!partial.left, right: !!partial.right,
    }, "dpad");
  };
  TouchGamepadStudioV11.prototype.setDpadVector = function (dx, dy) {
    var desc = computeDpad(dx, dy, this.dpadThreshold);
    return this._applyDpad(desc, "dpad");
  };
  TouchGamepadStudioV11.prototype.pressDpad = function (token) {
    var dir = dpadTokenToDir(token);
    if (!dir) return this.getDpad();
    var flags = { up: this._dpad.up, down: this._dpad.down, left: this._dpad.left, right: this._dpad.right };
    flags[dir] = true;
    return this._applyDpad(flags, "dpad");
  };
  TouchGamepadStudioV11.prototype.releaseDpad = function (token) {
    if (token === undefined) return this._applyDpad({ up: false, down: false, left: false, right: false }, "dpad");
    var dir = dpadTokenToDir(token);
    if (!dir) return this.getDpad();
    var flags = { up: this._dpad.up, down: this._dpad.down, left: this._dpad.left, right: this._dpad.right };
    flags[dir] = false;
    return this._applyDpad(flags, "dpad");
  };
  TouchGamepadStudioV11.prototype.clearDpad = function () { return this.releaseDpad(); };

  /* ---- face buttons + analog triggers ---- */
  TouchGamepadStudioV11.prototype.getButton = function (name) {
    var b = normalizeButtonName(name);
    if (!b) return null;
    var cur = this._buttons[b];
    return { name: b, pressed: cur.pressed, value: cur.value };
  };
  TouchGamepadStudioV11.prototype.setButton = function (name, pressed, value) {
    var b = normalizeButtonName(name);
    if (!b) return null;
    var cur = this._buttons[b];
    var v = value === undefined ? (pressed ? 1 : 0) : clamp(isNum(value) ? value : 0, 0, 1);
    if (!pressed) v = 0;
    var changed = cur.pressed !== !!pressed || round4(cur.value) !== round4(v);
    cur.pressed = !!pressed;
    cur.value = round4(v);
    if (changed) {
      this.stats.buttonEvents++;
      this._emitState("button");
      this._call(this.onButton, { type: "gamepad.button", button: b, name: b, pressed: cur.pressed, value: cur.value });
    }
    return this.getButton(b);
  };
  TouchGamepadStudioV11.prototype.pressButton = function (name, value) {
    return this.setButton(name, true, value === undefined ? 1 : value);
  };
  TouchGamepadStudioV11.prototype.releaseButton = function (name) {
    return this.setButton(name, false, 0);
  };
  TouchGamepadStudioV11.prototype.setTrigger = function (name, value01) {
    var b = normalizeButtonName(name);
    if (!b) return null;
    var v = clamp(isNum(value01) ? value01 : 0, 0, 1);
    return this.setButton(b, v > 0, v);
  };
  TouchGamepadStudioV11.prototype.pressTrigger = TouchGamepadStudioV11.prototype.setTrigger;
  TouchGamepadStudioV11.prototype.isPressed = function (name) {
    var b = normalizeButtonName(name);
    return b ? this._buttons[b].pressed : false;
  };

  /* ---- key / macro dispatch (timed kseq) ---- */
  TouchGamepadStudioV11.prototype._nextKseq = function () { this._kseq++; return this._kseq; };
  TouchGamepadStudioV11.prototype._dispatchKeys = function (ctl, action, keys, extraFields) {
    var keyList = (keys || []).slice();
    var label = keyList.join("+");
    var msg = {
      type: action === "release" ? "virtual_keys_release" : (keyList.length > 1 ? "combination_keys_press" : "virtual_keys_press"),
      action: action, phase: action,
      controlId: ctl ? ctl.id : null,
      label: label, keys: keyList, key: keyList.length === 1 ? keyList[0] : label,
      kseq: this._nextKseq(),
    };
    if (ctl) {
      msg.isMacroReplace = !!ctl.binding.isMacroReplace;
      msg.pressAndLock = !!ctl.binding.pressAndLock;
      msg.locked = this._locked.has(ctl.id);
    }
    if (extraFields) for (var k in extraFields) msg[k] = extraFields[k];
    this.stats.keyEvents++;
    this._emit(msg);
    this._call(this.onKey, msg);
    return msg;
  };
  TouchGamepadStudioV11.prototype._trackMacroTimer = function (controlId, timerId) {
    if (!this._macroTimers.has(controlId)) this._macroTimers.set(controlId, new Set());
    this._macroTimers.get(controlId).add(timerId);
  };
  TouchGamepadStudioV11.prototype._untrackMacroTimer = function (controlId, timerId) {
    var set = this._macroTimers.get(controlId);
    if (set) { set.delete(timerId); if (!set.size) this._macroTimers.delete(controlId); }
  };
  TouchGamepadStudioV11.prototype.cancelMacros = function (controlId) {
    var self = this;
    var ids = controlId ? [controlId] : Array.from(this._macroTimers.keys());
    ids.forEach(function (id) {
      var set = self._macroTimers.get(id);
      if (set) { set.forEach(function (t) { self._clearTimeout(t); }); self._macroTimers.delete(id); }
    });
  };
  TouchGamepadStudioV11.prototype._scheduleMacroStep = function (ctl, steps, idx) {
    var self = this;
    if (idx >= steps.length) return;
    var step = steps[idx];
    var run = function () {
      if (step.action === "wait") {
        self._scheduleMacroStep(ctl, steps, idx + 1);
        return;
      }
      self.stats.macroSteps++;
      self._dispatchKeys(ctl, step.action === "release" ? "release" : "press", step.keys, { macroStep: true, stepIndex: idx });
      self._scheduleMacroStep(ctl, steps, idx + 1);
    };
    var delay = 0;
    if (step.action === "wait") delay = step.delayMs || 0;
    else if (idx > 0) delay = step.delayMs || 0;
    if (delay > 0) {
      var timerId = self._setTimeout(function () {
        self._untrackMacroTimer(ctl.id, timerId);
        run();
      }, delay);
      self._trackMacroTimer(ctl.id, timerId);
    } else {
      run();
    }
  };
  TouchGamepadStudioV11.prototype.pressCustomButton = function (idOrLabel) {
    var ctl = this._findControl(idOrLabel);
    if (!ctl || ctl.kind === "stick" || ctl.kind === "dpad") return null;
    var binding = ctl.binding || {};
    var keys = (binding.keys && binding.keys.length) ? binding.keys : comboKeys(ctl.label);
    var steps = Array.isArray(binding.macroSteps) ? binding.macroSteps : [];

    if (binding.pressAndLock) {
      if (!this._locked.has(ctl.id)) {
        this._locked.add(ctl.id);
        if (steps.length && binding.isMacroReplace) {
          this._scheduleMacroStep(ctl, steps, 0);
        } else {
          this._dispatchKeys(ctl, "press", keys, { locked: true });
          if (steps.length) this._scheduleMacroStep(ctl, steps, 0);
        }
        this._emitState("custom-lock", true);
        return this.getControl(ctl.id);
      }
      this._locked.delete(ctl.id);
      this.cancelMacros(ctl.id);
      this._dispatchKeys(ctl, "release", keys, { locked: false });
      this._emitState("custom-unlock", true);
      return this.getControl(ctl.id);
    }

    if (steps.length) {
      if (!binding.isMacroReplace && keys.length) this._dispatchKeys(ctl, "press", keys, {});
      this._scheduleMacroStep(ctl, steps, 0);
    } else {
      this._dispatchKeys(ctl, "press", keys, {});
    }
    this._emitState("custom-press", true);
    return this.getControl(ctl.id);
  };
  TouchGamepadStudioV11.prototype.releaseCustomButton = function (idOrLabel, force) {
    var ctl = this._findControl(idOrLabel);
    if (!ctl || ctl.kind === "stick" || ctl.kind === "dpad") return null;
    var wasLocked = this._locked.has(ctl.id);
    if (wasLocked && !force && !(ctl.binding && ctl.binding.pressAndLock)) this._locked.delete(ctl.id);
    if (wasLocked) this._locked.delete(ctl.id);
    this.cancelMacros(ctl.id);
    var binding = ctl.binding || {};
    var keys = (binding.keys && binding.keys.length) ? binding.keys : comboKeys(ctl.label);
    this._dispatchKeys(ctl, "release", keys, { locked: false });
    this._emitState("custom-release", true);
    return this.getControl(ctl.id);
  };
  TouchGamepadStudioV11.prototype.tapCustomButton = function (idOrLabel) {
    var ctl = this._findControl(idOrLabel);
    if (!ctl) return null;
    this.pressCustomButton(ctl.id);
    if (!(ctl.binding && ctl.binding.pressAndLock)) this.releaseCustomButton(ctl.id, true);
    return this.getControl(ctl.id);
  };
  TouchGamepadStudioV11.prototype.isLocked = function (idOrLabel) {
    var ctl = this._findControl(idOrLabel);
    return ctl ? this._locked.has(ctl.id) : false;
  };

  /** Generic control press/release used by DOM pointers (lock-aware). */
  TouchGamepadStudioV11.prototype.pressControl = function (idOrLabel, arg) {
    var ctl = this._findControl(idOrLabel);
    if (!ctl) return null;
    if (ctl.kind === "stick") {
      var b = ctl.side === "right" ? "R3" : "L3";
      return this.pressButton(b);
    }
    if (ctl.kind === "dpad") {
      if (arg !== undefined) return this.pressDpad(arg);
      return this.getDpad();
    }
    if (ctl.kind === "trigger") return this.setTrigger(ctl.button || ctl.label, 1);
    if (ctl.kind === "button") {
      // Custom-bound face/system buttons in a preset are plain buttons;
      // a button control carrying macro steps dispatches as a macro.
      if (ctl.binding && Array.isArray(ctl.binding.macroSteps) && ctl.binding.macroSteps.length) return this.pressCustomButton(ctl.id);
      return this.pressButton(ctl.button || ctl.label);
    }
    return this.pressCustomButton(ctl.id);
  };
  TouchGamepadStudioV11.prototype.releaseControl = function (idOrLabel, arg) {
    var ctl = this._findControl(idOrLabel);
    if (!ctl) return null;
    if (ctl.kind === "stick") return this.releaseButton(ctl.side === "right" ? "R3" : "L3");
    if (ctl.kind === "dpad") {
      if (arg !== undefined) return this.releaseDpad(arg);
      return this.clearDpad();
    }
    if (ctl.kind === "trigger") return this.setTrigger(ctl.button || ctl.label, 0);
    if (ctl.kind === "custom" && ctl.binding && ctl.binding.pressAndLock && this._locked.has(ctl.id)) {
      return this.getControl(ctl.id); // locked buttons stay engaged until next press
    }
    if (ctl.kind === "button") return this.releaseButton(ctl.button || ctl.label);
    return this.releaseCustomButton(ctl.id, true);
  };

  /* ---- state snapshot ---- */
  TouchGamepadStudioV11.prototype.getState = function () {
    var buttons = {};
    var named = {};
    for (var i = 0; i < CANONICAL_BUTTONS.length; i++) {
      var name = CANONICAL_BUTTONS[i];
      buttons[name] = { pressed: this._buttons[name].pressed, value: this._buttons[name].value };
      named[name] = this._buttons[name].pressed;
    }
    var dpad = this.getDpad();
    return {
      preset: this.presetName,
      planName: this.planName,
      editMode: this.editMode,
      opacity: this.opacity,
      deadzone: this.deadzone,
      floatingOrigin: this.floatingOrigin,
      sizeScale: this.sizeScale,
      axes: [this.sticks.left.x, this.sticks.left.y, this.sticks.right.x, this.sticks.right.y],
      thumbsticks: { left: this.getStick("left"), right: this.getStick("right") },
      buttons: buttons,
      namedButtons: named,
      dpad: dpad,
      dpadCombo: dpad.combo,
      locked: Array.from(this._locked),
      controls: this.listControls(),
    };
  };
  TouchGamepadStudioV11.prototype.getStats = function () { return Object.assign({}, this.stats); };

  /* ---- layout editor ---- */
  TouchGamepadStudioV11.prototype.setEditMode = function (on) {
    var next = !!on;
    var changed = next !== this.editMode;
    this.editMode = next;
    if (!next) this._drag = null;
    if (changed) {
      this.stats.layoutEvents++;
      this._emit({ type: "gamepad.editmode", editMode: this.editMode });
      this._syncDom();
    }
    return this.editMode;
  };
  TouchGamepadStudioV11.prototype.isEditMode = function () { return this.editMode; };
  TouchGamepadStudioV11.prototype.moveControl = function (idOrLabel, relX, relY) {
    var ctl = this._findControl(idOrLabel);
    if (!ctl) return null;
    if (isNum(relX)) ctl.relX = round2(clamp(relX, 0, 100));
    if (isNum(relY)) ctl.relY = round2(clamp(relY, 0, 100));
    this.stats.layoutEvents++;
    this._emit({ type: "gamepad.layout", controlId: ctl.id, relX: ctl.relX, relY: ctl.relY, radius: ctl.radius });
    this._syncDom();
    return deepCopy(ctl);
  };
  TouchGamepadStudioV11.prototype.dragControl = function (idOrLabel, relX, relY) {
    if (!this.editMode) return null;
    return this.moveControl(idOrLabel, relX, relY);
  };
  TouchGamepadStudioV11.prototype.beginDrag = function (idOrLabel, nx, ny) {
    if (!this.editMode) return false;
    var ctl = this._findControl(idOrLabel);
    if (!ctl) return false;
    var fx = isNum(nx) ? nx : ctl.relX / 100;
    var fy = isNum(ny) ? ny : ctl.relY / 100;
    this._drag = { id: ctl.id, offsetX: ctl.relX - fx * 100, offsetY: ctl.relY - fy * 100 };
    this.selectedControlId = ctl.id;
    return true;
  };
  TouchGamepadStudioV11.prototype.dragTo = function (nx, ny) {
    if (!this.editMode || !this._drag || !isNum(nx) || !isNum(ny)) return null;
    return this.moveControl(this._drag.id, nx * 100 + this._drag.offsetX, ny * 100 + this._drag.offsetY);
  };
  TouchGamepadStudioV11.prototype.endDrag = function () {
    var drag = this._drag;
    this._drag = null;
    return drag ? this.getControl(drag.id) : null;
  };
  TouchGamepadStudioV11.prototype.resizeControl = function (idOrLabel, radius) {
    var ctl = this._findControl(idOrLabel);
    if (!ctl || !isNum(radius)) return null;
    ctl.radius = round2(clamp(radius, 2, 40));
    this.stats.layoutEvents++;
    this._emit({ type: "gamepad.layout", controlId: ctl.id, relX: ctl.relX, relY: ctl.relY, radius: ctl.radius });
    this._syncDom();
    return deepCopy(ctl);
  };
  TouchGamepadStudioV11.prototype.setControlSize = TouchGamepadStudioV11.prototype.resizeControl;
  TouchGamepadStudioV11.prototype.setControlRadius = TouchGamepadStudioV11.prototype.resizeControl;
  TouchGamepadStudioV11.prototype.setSelectedControl = function (idOrLabel) {
    var ctl = this._findControl(idOrLabel);
    this.selectedControlId = ctl ? ctl.id : null;
    return ctl ? deepCopy(ctl) : null;
  };
  TouchGamepadStudioV11.prototype.setOpacity = function (v) {
    if (isNum(v)) this.opacity = round4(clamp(v, 0.1, 1));
    this._syncDom();
    return this.opacity;
  };
  TouchGamepadStudioV11.prototype.setGlobalOpacity = TouchGamepadStudioV11.prototype.setOpacity;
  TouchGamepadStudioV11.prototype.setSizeScale = function (s) {
    if (isNum(s)) this.sizeScale = clamp(s, 0.5, 2);
    this._syncDom();
    return this.sizeScale;
  };
  TouchGamepadStudioV11.prototype.getEffectiveRadius = function (idOrLabel) {
    var ctl = this._findControl(idOrLabel);
    return ctl ? round2(ctl.radius * this.sizeScale) : null;
  };
  TouchGamepadStudioV11.prototype.addButton = function (spec) {
    if (!isPlainObject(spec)) return null;
    var normalized;
    if (spec.type && spec.label && (spec.icon || spec.display_name)) {
      var used = new Set(this.controls.map(function (c) { return c.id; }));
      normalized = controlFromVKEntry(spec, this.controls.length, used);
    } else {
      normalized = normalizeControl(spec, this.controls.length);
    }
    normalized.id = this._uniqueId(normalized.id);
    this.controls.push(normalized);
    this.stats.layoutEvents++;
    this._emit({ type: "gamepad.layout", action: "add", controlId: normalized.id, relX: normalized.relX, relY: normalized.relY, radius: normalized.radius });
    this._renderControls();
    return deepCopy(normalized);
  };
  TouchGamepadStudioV11.prototype.addControl = TouchGamepadStudioV11.prototype.addButton;
  TouchGamepadStudioV11.prototype.addCustomButton = function (spec) { return this.addButton(spec); };
  TouchGamepadStudioV11.prototype.deleteButton = function (idOrLabel) {
    var ctl = this._findControl(idOrLabel);
    if (!ctl) return false;
    this.cancelMacros(ctl.id);
    this._locked.delete(ctl.id);
    this.controls = this.controls.filter(function (c) { return c.id !== ctl.id; });
    if (this.selectedControlId === ctl.id) this.selectedControlId = null;
    this.stats.layoutEvents++;
    this._emit({ type: "gamepad.layout", action: "delete", controlId: ctl.id });
    this._renderControls();
    return true;
  };
  TouchGamepadStudioV11.prototype.removeControl = TouchGamepadStudioV11.prototype.deleteButton;
  TouchGamepadStudioV11.prototype.deleteControl = TouchGamepadStudioV11.prototype.deleteButton;

  TouchGamepadStudioV11.prototype.applyPreset = function (name) {
    var preset = buildPreset(name);
    if (!preset) throw new Error("TouchGamepadStudioV11: unknown preset \"" + name + "\" (valid: " + PRESET_NAMES.join(", ") + ")");
    this.cancelMacros();
    this._resetTransient();
    this.presetName = preset.name;
    this.planName = preset.displayName + " Plan";
    this.opacity = preset.opacity;
    this.deadzone = preset.deadzone;
    this.floatingOrigin = preset.floatingOrigin;
    this.sizeScale = preset.sizeScale;
    this.controls = preset.controls.map(function (c, i) { return normalizeControl(c, i); });
    this.selectedControlId = null;
    this._drag = null;
    this._emit({ type: "gamepad.layout", action: "preset", preset: this.presetName });
    this._emitState("preset", true);
    this._renderControls();
    return this.presetName;
  };
  TouchGamepadStudioV11.prototype.loadPreset = TouchGamepadStudioV11.prototype.applyPreset;
  TouchGamepadStudioV11.prototype.setPreset = TouchGamepadStudioV11.prototype.applyPreset;
  TouchGamepadStudioV11.prototype.getPresetName = function () { return this.presetName; };
  TouchGamepadStudioV11.prototype.listPresets = function () { return PRESET_NAMES.slice(); };

  /* ---- VKPlan export / import / cloud sync ---- */
  TouchGamepadStudioV11.prototype.exportPlan = function () {
    var self = this;
    return {
      config_info: {
        name: this.planName,
        source: "YoYoTouchGamepadStudioV11",
        preset: this.presetName,
        version: 1,
        settings: { opacity: this.opacity, deadzone: this.deadzone, floatingOrigin: this.floatingOrigin, sizeScale: this.sizeScale },
      },
      virtual_keys: this.controls.map(function (c) { return controlToVKEntry(c); }),
    };
  };
  TouchGamepadStudioV11.prototype.exportPlanObject = TouchGamepadStudioV11.prototype.exportPlan;
  TouchGamepadStudioV11.prototype.exportPlanJSON = function () { return JSON.stringify(this.exportPlan(), null, 2); };
  TouchGamepadStudioV11.prototype.exportPlanJson = TouchGamepadStudioV11.prototype.exportPlanJSON;

  TouchGamepadStudioV11.prototype.importPlan = function (input) {
    var plan = unwrapPlan(input); // throws on malformed input, state untouched
    var parsed = validatePlanObject(plan); // fully validated before any mutation
    this.cancelMacros();
    this._resetTransient();
    var settings = isPlainObject(parsed.info.settings) ? parsed.info.settings : {};
    if (isNum(settings.opacity)) this.opacity = clamp(settings.opacity, 0.1, 1);
    if (isNum(settings.deadzone)) this.deadzone = clamp(settings.deadzone, 0, 0.95);
    if (typeof settings.floatingOrigin === "boolean") this.floatingOrigin = settings.floatingOrigin;
    if (isNum(settings.sizeScale)) this.sizeScale = clamp(settings.sizeScale, 0.5, 2);
    this.controls = parsed.controls;
    if (typeof parsed.info.name === "string" && parsed.info.name) this.planName = parsed.info.name;
    this.presetName = PRESET_NAMES.indexOf(parsed.info.preset) >= 0 ? parsed.info.preset : "custom";
    this.selectedControlId = null;
    this._drag = null;
    this.stats.imports++;
    this._emit({ type: "keymap.vkplan.import", preset: this.presetName, planName: this.planName, controlCount: this.controls.length });
    this._emitState("import", true);
    this._renderControls();
    return this.exportPlan();
  };

  TouchGamepadStudioV11.prototype.syncToCloud = function () {
    var plan = this.exportPlan();
    var json = JSON.stringify(plan);
    var envelope = {
      type: "keymap.vkplan.sync",
      roomId: this.roomId,
      timestampMs: this.now(),
      preset: this.presetName,
      planName: this.planName,
      plan: plan,
      json: json,
      checksum: fnv1aHex(json),
      controlCount: this.controls.length,
    };
    this.stats.syncs++;
    this._emit(envelope);
    this._call(this.onSync, envelope);
    return envelope;
  };

  /* ---- optional DOM rendering (guarded; headless-safe) ---- */
  TouchGamepadStudioV11.prototype.mount = function (target) {
    if (!target || typeof target.appendChild !== "function") return false;
    var doc = target.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (!doc || typeof doc.createElement !== "function") return false;
    var self = this;
    var root = doc.createElement("div");
    root.setAttribute("class", "yy11-touch-studio");
    if (root.style) {
      root.style.position = "absolute";
      root.style.inset = "0";
      root.style.pointerEvents = "none";
      root.style.touchAction = "none";
      root.style.opacity = String(this.opacity);
    }
    target.appendChild(root);
    this.rootEl = root;
    this._doc = doc;
    this._renderControls();
    this._renderEditPanel();
    this._syncDom();
    return true;
  };
  TouchGamepadStudioV11.prototype.render = function (target) {
    if (target) return this.mount(target);
    this._syncDom();
    return true;
  };
  TouchGamepadStudioV11.prototype._renderEditPanel = function () {
    if (!this.rootEl || !this._doc) return;
    var doc = this._doc;
    var self = this;
    var panel = doc.createElement("div");
    panel.setAttribute("class", "yy11-tg-edit-panel");
    panel.setAttribute("data-role", "edit-panel");
    if (panel.style) { panel.style.pointerEvents = "auto"; panel.style.display = this.editMode ? "flex" : "none"; }

    var opacityLabel = doc.createElement("label");
    opacityLabel.textContent = "Opacity";
    var opacitySlider = doc.createElement("input");
    opacitySlider.setAttribute("type", "range");
    opacitySlider.setAttribute("min", "0.1");
    opacitySlider.setAttribute("max", "1");
    opacitySlider.setAttribute("step", "0.05");
    opacitySlider.setAttribute("value", String(this.opacity));
    opacitySlider.setAttribute("data-role", "opacity-slider");
    if (typeof opacitySlider.addEventListener === "function") {
      opacitySlider.addEventListener("input", function (ev) {
        var v = ev && ev.target ? parseFloat(ev.target.value) : NaN;
        self.setOpacity(v);
      });
    }
    panel.appendChild(opacityLabel);
    panel.appendChild(opacitySlider);

    var sizeLabel = doc.createElement("label");
    sizeLabel.textContent = "Size";
    var sizeSlider = doc.createElement("input");
    sizeSlider.setAttribute("type", "range");
    sizeSlider.setAttribute("min", "0.5");
    sizeSlider.setAttribute("max", "2");
    sizeSlider.setAttribute("step", "0.1");
    sizeSlider.setAttribute("value", String(this.sizeScale));
    sizeSlider.setAttribute("data-role", "size-slider");
    if (typeof sizeSlider.addEventListener === "function") {
      sizeSlider.addEventListener("input", function (ev) {
        var v = ev && ev.target ? parseFloat(ev.target.value) : NaN;
        self.setSizeScale(v);
      });
    }
    panel.appendChild(sizeLabel);
    panel.appendChild(sizeSlider);

    this.rootEl.appendChild(panel);
    this._panelEl = panel;
    this._opacitySliderEl = opacitySlider;
    this._sizeSliderEl = sizeSlider;
  };
  TouchGamepadStudioV11.prototype._renderControls = function () {
    if (!this.rootEl || !this._doc) return;
    // Rebuild control elements from scratch (layout changes are cheap here).
    if (typeof this.rootEl.removeChild === "function") {
      var snapshot = this.rootEl.children ? Array.prototype.slice.call(this.rootEl.children) : [];
      for (var i = 0; i < snapshot.length; i++) {
        if (snapshot[i] !== this._panelEl) {
          try { this.rootEl.removeChild(snapshot[i]); } catch (e) { /* detached already */ }
        }
      }
    }
    this._controlEls = new Map();
    this._knobEls = new Map();
    var doc = this._doc;
    var self = this;
    this.controls.forEach(function (ctl) {
      var el = doc.createElement("div");
      el.setAttribute("class", "yy11-tg-control yy11-tg-" + ctl.kind);
      el.setAttribute("data-control-id", ctl.id);
      el.setAttribute("data-kind", ctl.kind);
      el.textContent = ctl.displayName || ctl.label;
      if (el.style) {
        el.style.position = "absolute";
        el.style.pointerEvents = "auto";
        el.style.touchAction = "none";
        el.style.borderRadius = "50%";
        el.style.transform = "translate(-50%,-50%)";
        el.style.background = "rgba(255,255,255,0.18)";
        el.style.color = "#fff";
        el.style.textAlign = "center";
      }
      if (ctl.kind === "stick") {
        var knob = doc.createElement("div");
        knob.setAttribute("class", "yy11-tg-knob");
        knob.textContent = "";
        if (knob.style) {
          knob.style.position = "absolute";
          knob.style.left = "50%";
          knob.style.top = "50%";
          knob.style.width = "45%";
          knob.style.height = "45%";
          knob.style.borderRadius = "50%";
          knob.style.background = "rgba(255,255,255,0.35)";
          knob.style.transform = "translate(-50%,-50%)";
        }
        el.appendChild(knob);
        self._knobEls.set(ctl.id, knob);
      }
      if (typeof el.addEventListener === "function") {
        el.addEventListener("pointerdown", function (ev) { self._onControlPointerDown(ctl, el, ev); });
        el.addEventListener("pointermove", function (ev) { self._onControlPointerMove(ctl, el, ev); });
        el.addEventListener("pointerup", function (ev) { self._onControlPointerUp(ctl, el, ev); });
        el.addEventListener("pointerleave", function (ev) { self._onControlPointerUp(ctl, el, ev); });
        el.addEventListener("pointercancel", function (ev) { self._onControlPointerUp(ctl, el, ev); });
      }
      self.rootEl.appendChild(el);
      self._controlEls.set(ctl.id, el);
    });
    this._syncDom();
  };
  TouchGamepadStudioV11.prototype._fractionFromEvent = function (ev) {
    if (!ev) return null;
    if (isNum(ev.normalizedX) && isNum(ev.normalizedY)) return { x: ev.normalizedX, y: ev.normalizedY };
    var root = this.rootEl;
    if (root && typeof root.getBoundingClientRect === "function" && isNum(ev.clientX) && isNum(ev.clientY)) {
      var rect = root.getBoundingClientRect();
      if (rect && rect.width > 0) return { x: (ev.clientX - rect.left) / rect.width, y: (ev.clientY - rect.top) / (rect.height || rect.width) };
    }
    if (isNum(ev.x) && isNum(ev.y)) return { x: ev.x, y: ev.y };
    return null;
  };
  TouchGamepadStudioV11.prototype._onControlPointerDown = function (ctl, el, ev) {
    var frac = this._fractionFromEvent(ev);
    if (this.editMode) {
      if (frac) this.beginDrag(ctl.id, frac.x, frac.y);
      return;
    }
    if (ctl.kind === "stick" && frac) {
      this.stickPointerDown(ctl.side, frac.x, frac.y, ev ? ev.pointerId : undefined);
      return;
    }
    if (ctl.kind === "dpad" && frac) {
      var c = this._stickCenter(ctl.side || "left");
      this.setDpadVector((frac.x - ctl.relX / 100) * 4, (frac.y - ctl.relY / 100) * 4);
      return;
    }
    this.pressControl(ctl.id);
  };
  TouchGamepadStudioV11.prototype._onControlPointerMove = function (ctl, el, ev) {
    var frac = this._fractionFromEvent(ev);
    if (this.editMode) {
      if (frac) this.dragTo(frac.x, frac.y);
      return;
    }
    if (!frac) return;
    if (ctl.kind === "stick") this.stickPointerMove(ctl.side, frac.x, frac.y);
    else if (ctl.kind === "dpad") this.setDpadVector((frac.x - ctl.relX / 100) * 4, (frac.y - ctl.relY / 100) * 4);
  };
  TouchGamepadStudioV11.prototype._onControlPointerUp = function (ctl, el, ev) {
    if (this.editMode) { this.endDrag(); return; }
    if (ctl.kind === "stick") this.stickPointerUp(ctl.side);
    else if (ctl.kind === "dpad") this.clearDpad();
    else this.releaseControl(ctl.id);
  };
  TouchGamepadStudioV11.prototype._syncDom = function () {
    if (!this.rootEl) return;
    if (this.rootEl.style) this.rootEl.style.opacity = String(this.opacity);
    if (this.rootEl.classList && typeof this.rootEl.classList.toggle === "function") {
      this.rootEl.classList.toggle("yy11-edit-mode", this.editMode);
    }
    if (this._panelEl && this._panelEl.style) this._panelEl.style.display = this.editMode ? "flex" : "none";
    var self = this;
    this.controls.forEach(function (ctl) {
      var el = self._controlEls.get(ctl.id);
      if (!el) return;
      if (el.style) {
        var d = ctl.radius * self.sizeScale * 2;
        el.style.left = ctl.relX + "%";
        el.style.top = ctl.relY + "%";
        el.style.width = d + "%";
        el.style.height = d + "%";
      }
      var knob = self._knobEls.get(ctl.id);
      if (knob && knob.style && ctl.kind === "stick") {
        var st = self.sticks[ctl.side];
        knob.style.transform = "translate(calc(-50% + " + (st.x * 50) + "%), calc(-50% + " + (st.y * 50) + "%))";
      }
    });
  };
  TouchGamepadStudioV11.prototype.destroy = function () {
    this.cancelMacros();
    this._destroyed = true;
    this._drag = null;
    if (this.rootEl && this.rootEl.parentNode && typeof this.rootEl.parentNode.removeChild === "function") {
      try { this.rootEl.parentNode.removeChild(this.rootEl); } catch (e) { /* already gone */ }
    }
    this.rootEl = null;
  };
  TouchGamepadStudioV11.prototype.dispose = TouchGamepadStudioV11.prototype.destroy;

  /* ------------------------------------------------------------------ */
  /* StylusPenInputBridgeV11                                             */
  /* ------------------------------------------------------------------ */

  function decodePenButtons(e, phase) {
    var bits = e && isNum(e.buttons) ? (e.buttons | 0) : 0;
    var tip = !!(bits & 1);
    var barrel = !!(bits & 2);
    var eraser = !!(bits & 32);
    if (e && e.button === 0 && (phase === "down" || phase === "up")) tip = true;
    if (e && e.button === 2) barrel = true;
    if (e && e.button === 5) eraser = true;
    if (e && e.tip !== undefined) tip = !!e.tip;
    if (e && e.barrel !== undefined) barrel = !!e.barrel;
    if (e && e.eraser !== undefined) eraser = !!e.eraser;
    if (e && e.buttons && isPlainObject(e.buttons)) {
      if (e.buttons.tip !== undefined) tip = !!e.buttons.tip;
      if (e.buttons.barrel !== undefined) barrel = !!e.buttons.barrel;
      if (e.buttons.eraser !== undefined) eraser = !!e.buttons.eraser;
    }
    return { tip: tip, barrel: barrel, eraser: eraser };
  }

  function StylusPenInputBridgeV11(opts) {
    var o = isPlainObject(opts) ? opts : {};
    this.roomId = typeof o.roomId === "string" ? o.roomId : "room-1";
    this.now = typeof o.now === "function" ? o.now : function () { return Date.now(); };
    this.onEvent = typeof o.onEvent === "function" ? o.onEvent : null;
    this.onPen = typeof o.onPen === "function" ? o.onPen : null;
    this.pressureMax = isNum(o.pressureMax) && o.pressureMax > 0 ? o.pressureMax : 8192;
    this.bounds = isPlainObject(o.bounds) ? { width: o.bounds.width, height: o.bounds.height } : null;
    this.target = null;
    this.attached = false;
    this.lastEvent = null;
    this._seq = 0;
    this.stats = { events: 0, ignoredNonPen: 0, downs: 0, moves: 0, ups: 0, hovers: 0, leaves: 0, cancels: 0, callbackErrors: 0 };
    var self = this;
    this._handlers = {
      pointerdown: function (ev) { self.handlePointerEvent(ev); },
      pointermove: function (ev) { self.handlePointerEvent(ev); },
      pointerup: function (ev) { self.handlePointerEvent(ev); },
      pointerleave: function (ev) { self.handlePointerEvent(ev); },
      pointercancel: function (ev) { self.handlePointerEvent(ev); },
    };
    if (o.target) this.attach(o.target);
    else if (o.canvas) this.attach(o.canvas);
  }
  StylusPenInputBridgeV11.prototype.setBounds = function (w, h) {
    if (isPlainObject(w)) { this.bounds = { width: w.width, height: w.height }; return this.bounds; }
    this.bounds = { width: w, height: h };
    return this.bounds;
  };
  StylusPenInputBridgeV11.prototype.attach = function (target) {
    if (!target || typeof target.addEventListener !== "function") return false;
    if (this.attached && this.target === target) return true;
    if (this.attached) this.detach();
    var types = Object.keys(this._handlers);
    for (var i = 0; i < types.length; i++) target.addEventListener(types[i], this._handlers[types[i]]);
    this.target = target;
    this.attached = true;
    return true;
  };
  StylusPenInputBridgeV11.prototype.detach = function () {
    if (this.target && typeof this.target.removeEventListener === "function") {
      var types = Object.keys(this._handlers);
      for (var i = 0; i < types.length; i++) this.target.removeEventListener(types[i], this._handlers[types[i]]);
    }
    this.target = null;
    this.attached = false;
    return true;
  };
  StylusPenInputBridgeV11.prototype.attachTo = StylusPenInputBridgeV11.prototype.attach;
  StylusPenInputBridgeV11.prototype.bind = StylusPenInputBridgeV11.prototype.attach;
  StylusPenInputBridgeV11.prototype._normalizeXY = function (e) {
    var x = null, y = null;
    if (isNum(e.normalizedX) && isNum(e.normalizedY)) { x = e.normalizedX; y = e.normalizedY; }
    else if (isNum(e.clientX) && isNum(e.clientY) && this.target && typeof this.target.getBoundingClientRect === "function") {
      var rect = null;
      try { rect = this.target.getBoundingClientRect(); } catch (err) { rect = null; }
      if (rect && isNum(rect.width) && rect.width > 0) {
        x = (e.clientX - (rect.left || 0)) / rect.width;
        y = (e.clientY - (rect.top || 0)) / (isNum(rect.height) && rect.height > 0 ? rect.height : rect.width);
      }
    }
    if (x === null && isNum(e.offsetX) && isNum(e.offsetY) && this.bounds && this.bounds.width > 0) {
      x = e.offsetX / this.bounds.width;
      y = e.offsetY / (this.bounds.height > 0 ? this.bounds.height : this.bounds.width);
    }
    if (x === null && isNum(e.x) && isNum(e.y) && e.x >= 0 && e.x <= 1 && e.y >= 0 && e.y <= 1) { x = e.x; y = e.y; }
    if (x === null && isNum(e.clientX) && isNum(e.clientY)) {
      if (this.bounds && this.bounds.width > 0) {
        x = e.clientX / this.bounds.width;
        y = e.clientY / (this.bounds.height > 0 ? this.bounds.height : this.bounds.width);
      } else if (e.clientX >= 0 && e.clientX <= 1 && e.clientY >= 0 && e.clientY <= 1) {
        x = e.clientX; y = e.clientY;
      } else { x = e.clientX; y = e.clientY; }
    }
    if (x === null && isNum(e.x) && isNum(e.y)) { x = e.x; y = e.y; }
    if (x === null) x = 0;
    if (y === null) y = 0;
    return { x: round4(clamp(x, 0, 1)), y: round4(clamp(y, 0, 1)) };
  };
  StylusPenInputBridgeV11.prototype.handlePointerEvent = function (e, opts) {
    if (!e || typeof e !== "object") return null;
    var simulated = !!(opts && opts.simulated) || e.simulatedPen === true || e.simulated === true;
    var isPen = e.pointerType === "pen" || simulated;
    if (!isPen) { this.stats.ignoredNonPen++; return null; }

    var typeMap = {
      pointerdown: "down", pointermove: "move", pointerup: "up",
      pointerleave: "leave", pointercancel: "cancel",
    };
    var phase = typeMap[e.type] || null;
    if (!phase && typeof e.phase === "string") phase = e.phase.toLowerCase();
    if (!phase && typeof e.action === "string") phase = e.action.toLowerCase();
    if (!phase) phase = "move";
    if (phase === "press" || phase === "start") phase = "down";
    if (phase === "release" || phase === "end") phase = "up";
    if (phase === "hover") phase = "move";

    var buttons = decodePenButtons(e, phase);
    var pressure = 0;
    if (isNum(e.pressure)) pressure = clamp(e.pressure, 0, 1);
    else if (isNum(e.pressure8192)) pressure = clamp(e.pressure8192 / this.pressureMax, 0, 1);
    else if (phase === "down" || phase === "move") pressure = buttons.tip ? 0.5 : 0;
    if ((phase === "up" || phase === "leave" || phase === "cancel") && !isNum(e.pressure) && !isNum(e.pressure8192)) pressure = 0;
    if (buttons.eraser && phase !== "up" && phase !== "leave" && !isNum(e.pressure) && !buttons.tip) pressure = 0.5;

    var hover;
    if (typeof e.hover === "boolean") hover = e.hover;
    else hover = phase === "move" && !buttons.tip && !buttons.barrel && !buttons.eraser && pressure === 0;

    var tiltX = clamp(isNum(e.tiltX) ? e.tiltX : 0, -90, 90);
    var tiltY = clamp(isNum(e.tiltY) ? e.tiltY : 0, -90, 90);
    var twistRaw = isNum(e.twist) ? e.twist : 0;
    var twist = ((twistRaw % 360) + 360) % 360;
    var altitude = clamp(90 - Math.sqrt(tiltX * tiltX + tiltY * tiltY), 0, 90);
    var pt = this._normalizeXY(e);

    this._seq++;
    var msg = {
      v: 1,
      type: "input.pen",
      roomId: this.roomId,
      seq: this._seq,
      timestampMs: this.now(),
      phase: phase,
      action: phase,
      pointerType: "pen",
      pointerId: e.pointerId === undefined ? null : e.pointerId,
      x: pt.x, y: pt.y,
      normalizedX: pt.x, normalizedY: pt.y,
      pressure: round4(pressure),
      pressure8192: clamp(Math.round(pressure * this.pressureMax), 0, this.pressureMax),
      tiltX: round4(tiltX), tiltY: round4(tiltY), twist: round4(twist),
      altitudeAngle: round4(altitude),
      buttons: { tip: buttons.tip, barrel: buttons.barrel, eraser: buttons.eraser },
      buttonsMask: isNum(e.buttons) ? (e.buttons | 0) : 0,
      tip: buttons.tip, barrel: buttons.barrel, eraser: buttons.eraser,
      hover: hover,
      inRange: phase !== "leave",
    };
    if (isNum(e.clientX)) msg.clientX = e.clientX;
    if (isNum(e.clientY)) msg.clientY = e.clientY;
    if (simulated) msg.simulated = true;

    this.stats.events++;
    if (phase === "down") this.stats.downs++;
    else if (phase === "move" && hover) { this.stats.hovers++; this.stats.moves++; }
    else if (phase === "move") this.stats.moves++;
    else if (phase === "up") this.stats.ups++;
    else if (phase === "leave") this.stats.leaves++;
    else if (phase === "cancel") this.stats.cancels++;

    this.lastEvent = msg;
    try { if (typeof this.onPen === "function") this.onPen(msg); } catch (err) { this.stats.callbackErrors++; }
    try { if (typeof this.onEvent === "function") this.onEvent(msg); } catch (err) { this.stats.callbackErrors++; }
    return msg;
  };
  /** Simulated pen test helper: same pipeline, pointerType forced to pen. */
  StylusPenInputBridgeV11.prototype.simulatePen = function (partial) {
    var p = isPlainObject(partial) ? partial : {};
    var phaseType = {
      down: "pointerdown", press: "pointerdown", start: "pointerdown",
      move: "pointermove", hover: "pointermove",
      up: "pointerup", release: "pointerup", end: "pointerup",
      leave: "pointerleave", cancel: "pointercancel",
    };
    var type = p.type || phaseType[String(p.phase || p.action || "down").toLowerCase()] || "pointerdown";
    var ev = { pointerType: "pen", type: type, simulatedPen: true, buttons: 0 };
    for (var k in p) ev[k] = p[k];
    if (isNum(p.x) && !isNum(ev.normalizedX)) ev.normalizedX = p.x;
    if (isNum(p.y) && !isNum(ev.normalizedY)) ev.normalizedY = p.y;
    if (ev.pointerType !== "pen") ev.pointerType = "pen";
    return this.handlePointerEvent(ev, { simulated: true });
  };
  StylusPenInputBridgeV11.prototype.simulatePointer = StylusPenInputBridgeV11.prototype.simulatePen;
  StylusPenInputBridgeV11.prototype.simulatePointerEvent = StylusPenInputBridgeV11.prototype.simulatePen;
  StylusPenInputBridgeV11.prototype.getLastEvent = function () { return this.lastEvent; };
  StylusPenInputBridgeV11.prototype.getStats = function () { return Object.assign({}, this.stats); };

  /* ------------------------------------------------------------------ */
  /* Public API                                                          */
  /* ------------------------------------------------------------------ */

  function createTouchGamepadStudio(opts) { return new TouchGamepadStudioV11(opts); }
  function createStylusPenBridge(opts) { return new StylusPenInputBridgeV11(opts); }

  var api = {
    VERSION: VERSION,
    TouchGamepadStudioV11: TouchGamepadStudioV11,
    StylusPenInputBridgeV11: StylusPenInputBridgeV11,
    createTouchGamepadStudio: createTouchGamepadStudio,
    createStylusPenBridge: createStylusPenBridge,
    createV11TouchStudio: createTouchGamepadStudio,
    PRESET_NAMES: PRESET_NAMES,
    PRESETS: PRESETS,
    CANONICAL_BUTTONS: CANONICAL_BUTTONS,
    DEFAULT_DEADZONE: DEFAULT_DEADZONE,
    DEFAULT_OPACITY: DEFAULT_OPACITY,
    DEFAULT_DPAD_THRESHOLD: DEFAULT_DPAD_THRESHOLD,
    applyRadialDeadzone: applyRadialDeadzone,
    computeDpad: computeDpad,
    normalizeButtonName: normalizeButtonName,
    normalizeSide: normalizeSide,
    decodePenButtons: decodePenButtons,
    buildPreset: function (name) {
      var p = buildPreset(name);
      return p ? deepCopy(p) : null;
    },
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  var root = typeof window !== "undefined" ? window : global;
  if (root) root.YoYoTouchGamepadStudioV11 = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
