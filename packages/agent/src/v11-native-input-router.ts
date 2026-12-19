/**
 * Native OS input routing helpers for v11 engines:
 *   - FPS relative mouse (FpsRelativeMouseEngine -> native relative move)
 *   - System hotkey routing (SystemHotkeyRouter -> unlock/local/SendSAS/forward)
 *   - Native stylus injection (StylusPenBridge -> applyPen with mouse fallback)
 *   - Native multitouch injection (MultiTouchDispatcher -> applyMultitouch with mouse fallback)
 *
 * Every entry point enforces `viewOnly` as a hard gate before touching the
 * InputAdapter, and falls back cleanly when native devices are unavailable.
 */
import type { KeyEvent } from "@yoyoremote/protocol";
import type { InputAdapter, NativePenInput, NativeTouchContactInput } from "./input.ts";
import type {
  FpsRelativeMouseEngine,
  PenHandleResult,
  RelMouseReportV11,
  SystemHotkeyRouter,
  TouchDispatchResult,
} from "./v11-input-pen-macro.ts";

export interface NativeDispatchResult {
  handled: boolean;
  mode: "native" | "mouse_fallback" | "blocked";
}

export function dispatchPenToInput(
  input: InputAdapter,
  res: PenHandleResult,
  width: number,
  height: number,
  viewOnly = false,
): NativeDispatchResult {
  if (viewOnly) return { handled: false, mode: "blocked" };
  const ev = res.event;
  const rx = Math.round(ev.xNorm * width);
  const ry = Math.round(ev.yNorm * height);

  const penPayload: NativePenInput = {
    x: rx,
    y: ry,
    xNorm: ev.xNorm,
    yNorm: ev.yNorm,
    width,
    height,
    pressure: ev.pressure01,
    tiltX: ev.tiltX,
    tiltY: ev.tiltY,
    twist: ev.twist,
    tip: ev.buttons.tip,
    barrel: ev.buttons.barrel,
    eraser: ev.buttons.eraser,
    inRange: ev.inRange,
    phase: ev.phase,
    pointerId: ev.pointerId,
  };

  if (typeof input.applyPen === "function" && input.applyPen(penPayload) === true) {
    return { handled: true, mode: "native" };
  }

  // Graceful fallback to standard mouse events when native pen device is unavailable.
  const button = ev.buttons.barrel ? 2 : 0;
  if (ev.buttons.tip || ev.phase === "contact") {
    input.apply({ kind: "mouse.move", x: rx, y: ry });
  }
  if (ev.buttons.tip && res.transition.includes("contact")) {
    input.apply({ kind: "mouse.down", button: button as 0 | 1 | 2, x: rx, y: ry });
  } else if (ev.phase === "up" || !ev.buttons.tip) {
    input.apply({ kind: "mouse.up", button: button as 0 | 1 | 2, x: rx, y: ry });
  } else {
    input.apply({ kind: "mouse.move", x: rx, y: ry });
  }
  return { handled: true, mode: "mouse_fallback" };
}

export function dispatchMultitouchToInput(
  input: InputAdapter,
  result: TouchDispatchResult,
  width: number,
  height: number,
  viewOnly = false,
): NativeDispatchResult {
  if (viewOnly) return { handled: false, mode: "blocked" };

  // Combine remaining active contacts with ending/cancelling contacts from this frame.
  const byId = new Map<number, NativeTouchContactInput>();
  for (const c of result.activeContacts) {
    byId.set(c.id, {
      id: c.id,
      x: Math.round(c.nx * width),
      y: Math.round(c.ny * height),
      xNorm: c.nx,
      yNorm: c.ny,
      width,
      height,
      pressure: c.pressure,
      phase: c.phase,
    });
  }
  for (const p of result.event.points) {
    if (p.phase === "end" || p.phase === "cancel") {
      byId.set(p.id, {
        id: p.id,
        x: Math.round(p.nx * width),
        y: Math.round(p.ny * height),
        xNorm: p.nx,
        yNorm: p.ny,
        width,
        height,
        pressure: 0,
        phase: p.phase,
      });
    }
  }
  const contacts = [...byId.values()];

  if (contacts.length > 0 && typeof input.applyMultitouch === "function" && input.applyMultitouch(contacts) === true) {
    return { handled: true, mode: "native" };
  }

  // Graceful single-cursor fallback (also used on macOS where public CGEvent lacks multitouch).
  for (const c of contacts) {
    if (c.phase === "start") {
      input.apply({ kind: "mouse.move", x: c.x, y: c.y });
      input.apply({ kind: "mouse.down", button: 0, x: c.x, y: c.y });
    } else if (c.phase === "move") {
      input.apply({ kind: "mouse.move", x: c.x, y: c.y });
    } else {
      input.apply({ kind: "mouse.up", button: 0, x: c.x, y: c.y });
    }
  }
  return { handled: true, mode: "mouse_fallback" };
}

export function dispatchRelativeMouseReports(
  input: InputAdapter,
  reports: RelMouseReportV11[],
  fallbackWidth = 1280,
  fallbackHeight = 720,
  viewOnly = false,
): number {
  if (viewOnly || reports.length === 0) return 0;
  let dispatched = 0;
  for (const r of reports) {
    if (typeof input.applyRelativeMouse === "function") {
      if (input.applyRelativeMouse(r.dx, r.dy, r.wheel, r.buttons)) {
        dispatched++;
      }
    } else {
      const st = input.state?.();
      const curX = typeof st?.mouseX === "number" ? st.mouseX : Math.round(fallbackWidth / 2);
      const curY = typeof st?.mouseY === "number" ? st.mouseY : Math.round(fallbackHeight / 2);
      const nx = Math.max(0, curX + r.dx);
      const ny = Math.max(0, curY + r.dy);
      if (input.apply({ kind: "mouse.move", x: nx, y: ny })) {
        dispatched++;
      }
      if (r.wheel !== 0) {
        input.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: r.wheel, x: nx, y: ny });
      }
    }
  }
  return dispatched;
}

export interface RouteFpsOptions {
  viewOnly?: boolean;
  buttons?: number;
  wheel?: number;
  atMs?: number;
  flushNow?: boolean;
  fallbackWidth?: number;
  fallbackHeight?: number;
}

export interface RouteFpsResult {
  applied: boolean;
  reports: number;
  pendingAggregation: boolean;
}

export function routeFpsRelativeDelta(
  input: InputAdapter,
  fpsMouse: FpsRelativeMouseEngine | null | undefined,
  dx: number,
  dy: number,
  opts: RouteFpsOptions = {},
): RouteFpsResult {
  if (opts.viewOnly) return { applied: false, reports: 0, pendingAggregation: false };
  const w = opts.fallbackWidth ?? 1280;
  const h = opts.fallbackHeight ?? 720;

  if (fpsMouse && fpsMouse.locked) {
    const reports = fpsMouse.push(dx, dy, {
      buttons: opts.buttons,
      wheel: opts.wheel,
      atMs: opts.atMs,
    });
    if (opts.flushNow && fpsMouse.hasPendingAggregation) {
      reports.push(...fpsMouse.flush(opts.atMs));
    }
    const dispatched = dispatchRelativeMouseReports(input, reports, w, h, false);
    return {
      applied: true,
      reports: dispatched,
      pendingAggregation: fpsMouse.hasPendingAggregation,
    };
  }

  // Unlocked relative event: still prefer native relative mouse when available.
  const rdx = Math.round(dx);
  const rdy = Math.round(dy);
  if (typeof input.applyRelativeMouse === "function") {
    const ok = input.applyRelativeMouse(rdx, rdy, opts.wheel ?? 0, opts.buttons ?? 0);
    return { applied: ok, reports: ok ? 1 : 0, pendingAggregation: false };
  }
  const st = input.state?.();
  const curX = typeof st?.mouseX === "number" ? st.mouseX : Math.round(w / 2);
  const curY = typeof st?.mouseY === "number" ? st.mouseY : Math.round(h / 2);
  const ok = input.apply({ kind: "mouse.move", x: Math.max(0, curX + rdx), y: Math.max(0, curY + rdy) });
  return { applied: ok, reports: ok ? 1 : 0, pendingAggregation: false };
}

export interface RouteKeyboardResult {
  applied: boolean;
  action: "unlock" | "local" | "system_action" | "forward" | "blocked";
  chord?: string;
  reason?: string;
  systemAction?: string;
}

export function routeKeyboardWithHotkeys(
  input: InputAdapter,
  hotkeys: SystemHotkeyRouter | null | undefined,
  event: KeyEvent,
  opts: { viewOnly?: boolean; onUnlock?: () => void } = {},
): RouteKeyboardResult {
  if (opts.viewOnly) return { applied: false, action: "blocked" };

  if (hotkeys) {
    try {
      const decision = hotkeys.route({
        code: event.code,
        key: event.key,
        modifiers: event.modifiers,
      });
      if (decision.action === "unlock") {
        if (event.kind === "key.down") opts.onUnlock?.();
        return { applied: false, action: "unlock", chord: decision.chord };
      }
      if (decision.action === "local") {
        return { applied: false, action: "local", chord: decision.chord, reason: decision.reason };
      }
      if (decision.action === "system_action") {
        // Ctrl+Alt+Del -> Win32 SendSAS on key.down; never synthesize raw keys.
        const sasApplied = event.kind === "key.down" ? input.sendSas?.() === true : false;
        return {
          applied: sasApplied,
          action: "system_action",
          chord: decision.chord,
          systemAction: decision.systemAction,
        };
      }
      const applied = input.apply(event);
      return { applied, action: "forward", chord: decision.chord };
    } catch {
      // Malformed or unknown key tokens fall through safely to input.apply.
    }
  }

  const applied = input.apply(event);
  return { applied, action: "forward" };
}
