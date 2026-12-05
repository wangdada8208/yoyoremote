/**
 * Input injection adapters.
 *
 * Synthetic adapter keeps a visible remote-desktop state (cursor position,
 * pressed buttons, typed text, scroll) that the synthetic capture renders —
 * this makes the control loop observable end-to-end. The X11/xdotool adapter
 * is a stub documenting the real integration (xdotool mousemove/click/key).
 */
import type { InputEvent } from "@yoyoremote/protocol";
import type { CaptureAdapter, RemoteState } from "./capture.ts";

export interface InputAdapter {
  /** Apply one input event; returns whether it was applied. */
  apply(event: InputEvent): boolean;
  /** Current observable state (for the synthetic renderer). */
  state(): RemoteState;
  close(): void;
}

// ---------------------------------------------------------------------------
// Synthetic adapter
// ---------------------------------------------------------------------------

export class SyntheticInput implements InputAdapter {
  private state: RemoteState = { mouseX: 640, mouseY: 360, mouseDown: false, typed: "", scrollY: 0 };
  private capture: CaptureAdapter | null = null;

  attachCapture(c: CaptureAdapter): void {
    this.capture = c;
    c.setState?.(this.state);
  }

  apply(event: InputEvent): boolean {
    switch (event.kind) {
      case "mouse.move":
        this.state.mouseX = event.x;
        this.state.mouseY = event.y;
        break;
      case "mouse.down":
        this.state.mouseDown = true;
        break;
      case "mouse.up":
        this.state.mouseDown = false;
        break;
      case "mouse.wheel":
        this.state.scrollY = Math.max(0, this.state.scrollY + event.deltaY);
        break;
      case "key.down": {
        // printable keys append to the typed buffer; others are acknowledged
        if (event.key.length === 1) {
          this.state.typed = (this.state.typed + event.key).slice(-64);
        }
        break;
      }
      case "key.up":
        break;
      default:
        return false;
    }
    this.capture?.setState?.(this.state);
    return true;
  }

  state(): RemoteState {
    return this.state;
  }

  close(): void {}
}

// ---------------------------------------------------------------------------
// X11 / xdotool adapter (stub)
// ---------------------------------------------------------------------------

/**
 * Real desktop injection would map DOM codes to xdotool:
 *   xdotool mousemove --sync ${x} ${y}
 *   xdotool click 1|2|3
 *   xdotool key --clearmodifiers ${keysym}
 * Kept as a stub; the synthetic adapter is the default.
 */
export class XdotoolInput implements InputAdapter {
  apply(_event: InputEvent): boolean {
    throw new Error("xdotool input not bundled; run with YOYO_INPUT=synthetic");
  }
  state(): RemoteState {
    return { mouseX: 0, mouseY: 0, mouseDown: false, typed: "", scrollY: 0 };
  }
  close(): void {}
}

export function createInput(): InputAdapter {
  const kind = process.env.YOYO_INPUT ?? "synthetic";
  if (kind === "xdotool") return new XdotoolInput();
  return new SyntheticInput();
}