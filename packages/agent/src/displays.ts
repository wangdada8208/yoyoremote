/**
 * Multi-monitor manager.
 *
 * On Linux parses `xrandr --listmonitors` when available; otherwise exposes
 * two realistic virtual monitors. Supports `display.list` (display.info) and
 * live `display.select`.
 */
import { execFileSync } from "node:child_process";

export interface DisplayInfo {
  index: number;
  name?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
}

function virtualDisplays(): DisplayInfo[] {
  // Two realistic virtual monitors when xrandr is unavailable.
  return [
    { index: 0, name: "Virtual-1", x: 0, y: 0, width: 1920, height: 1080, primary: true },
    { index: 1, name: "Virtual-2", x: 1920, y: 0, width: 1920, height: 1080, primary: false },
  ];
}

export function listDisplays(): DisplayInfo[] {
  if (process.platform === "linux") {
    try {
      const out = execFileSync("xrandr", ["--listmonitors"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const lines = out.split("\n").filter((l) => /^\s*\d+:/.test(l));
      if (lines.length > 0) {
        return lines.map((line, i) => {
          // Format: " 0: +1920x1080+0+0 297x167mm  eDP1"
          const m = line.match(/\+?(\d+)x(\d+)\+(\d+)\+(\d+)/);
          const name = line.trim().split(/\s+/).pop();
          const w = m ? parseInt(m[1], 10) : 1920;
          const h = m ? parseInt(m[2], 10) : 1080;
          const x = m ? parseInt(m[3], 10) : i * 1920;
          const y = m ? parseInt(m[4], 10) : 0;
          return { index: i, name, x, y, width: w, height: h, primary: i === 0 };
        });
      }
    } catch {
      /* xrandr not available */
    }
  }
  return virtualDisplays();
}

let activeIndex = 0;

export function selectDisplay(index: number): boolean {
  const displays = listDisplays();
  if (index < 0 || index >= displays.length) return false;
  activeIndex = index;
  return true;
}

export function activeDisplay(): DisplayInfo {
  const displays = listDisplays();
  return displays[activeIndex] ?? displays[0];
}

export function activeIndexGet(): number {
  return activeIndex;
}
