import { LogicalSize } from "@tauri-apps/api/dpi";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getAllAvatarWindows, isAvatarWindowLabel } from "./avatar-windows";

export const BASE_WIDTH = 480;
export const BASE_HEIGHT = 750;

export type WindowSize = { width: number; height: number };

// Smallest scale the slider offers. Must match the min size set on avatar
// windows (avatar_windows.rs): without an explicit min, GTK pins min to the
// content requisition and silently ignores shrink requests (see
// gtk_window_compute_hints).
export const MIN_SCALE = 0.5;
export const MIN_WIDTH = Math.round(BASE_WIDTH * MIN_SCALE);
export const MIN_HEIGHT = Math.round(BASE_HEIGHT * MIN_SCALE);

export function sizeForScale(scale: number): WindowSize {
  const s = Math.max(MIN_SCALE, scale);
  return {
    width: Math.round(BASE_WIDTH * s),
    height: Math.round(BASE_HEIGHT * s),
  };
}

export function scaleForSize(size: WindowSize): number {
  return size.width / BASE_WIDTH;
}

/**
 * GTK derives min size from content when none is set, so lower the floor before
 * every resize. Failures are logged, not swallowed: a silent reject looks
 * identical to the bug this guards against.
 *
 * Targets: the current window when running inside a VRM avatar window (so
 * each avatar applies its own saved size), otherwise every open avatar window
 * (Settings' Window Size slider resizes all of them). With no avatar windows
 * open this is a silent no-op — the normal state right after launch, before
 * the first avatar is spawned, and the size is applied when it boots.
 */
export async function applyWindowSize(size: WindowSize): Promise<void> {
  const current = getCurrentWindow();
  const targets = isAvatarWindowLabel(current.label)
    ? [current]
    : await getAllAvatarWindows();
  for (const win of targets) {
    try {
      await win.setMinSize(new LogicalSize(MIN_WIDTH, MIN_HEIGHT));
      await win.setSize(new LogicalSize(size.width, size.height));
    } catch (e) {
      console.error("applyWindowSize failed", size, e);
    }
  }
}