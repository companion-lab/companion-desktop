// Webview-facing wrapper for the core "window sitting" tracker: the companion
// perches on another app's window and follows it. The native follower lives in
// app/src-tauri/src/window_sitting (Rust, so it keeps running while this
// webview is occluded and its timers are throttled); this module is the shared
// call surface for App.tsx and the plugin API (ctx.window).

import { invoke } from "@tauri-apps/api/core";
import type { LogicalPoint } from "./plugins/types";

/** One foreign application window the companion can sit on (logical px,
 *  top-left origin, global to the virtual desktop). */
export type SitTarget = {
  id: string;
  appName: string;
  /** May be empty: macOS hides titles without Screen Recording. */
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
};

/** Current sitting state, mirrored from the Rust tracker. */
export type SittingMode = "seat" | "feet";

export type SittingStatus = {
  attached: boolean;
  target: SitTarget | null;
  offsetX: number;
  offsetY: number;
  mode: SittingMode | string;
  /** False on sessions that cannot enumerate foreign windows (Wayland). */
  supported: boolean;
};

/** Avatar contact points measured in window-local CSS pixels. */
export type DropContacts = {
  /** Projected pelvis/seat contact. */
  seatX?: number | null;
  seatY?: number | null;
  /** Lowest opaque avatar row (feet fallback). */
  feetY?: number | null;
};

/** Payload of the host `window-sitting-changed` event. */
export type SittingEvent = {
  status: SittingStatus;
  reason: string | null;
};

export async function listSitTargets(): Promise<SitTarget[]> {
  return invoke<SitTarget[]>("window_sit_list");
}

export async function attachToWindow(
  targetId: string,
  offset?: LogicalPoint,
): Promise<SittingStatus> {
  return invoke<SittingStatus>("window_sit_attach", {
    target_id: targetId,
    offset_x: offset?.x ?? null,
    offset_y: offset?.y ?? null,
  });
}

export async function detachFromWindow(): Promise<SittingStatus> {
  return invoke<SittingStatus>("window_sit_detach");
}

export async function sittingStatus(): Promise<SittingStatus> {
  return invoke<SittingStatus>("window_sit_status");
}

export async function setSittingOffset(offset: LogicalPoint): Promise<SittingStatus> {
  return invoke<SittingStatus>("window_sit_set_offset", {
    offset_x: offset.x,
    offset_y: offset.y,
  });
}

/** Pause following while the user drags the perched avatar (the Rust side
 *  re-fits the offsets from where the drag lands on resume). */
export async function pauseFollowingForDrag(): Promise<void> {
  await invoke("window_sit_set_paused", { paused: true });
}

export async function resumeFollowingAfterDrag(): Promise<void> {
  await invoke("window_sit_set_paused", { paused: false });
}

/** Report the renderer's projected pelvis contact for manual Attach. */
export async function reportSeatAnchor(anchor: {
  x: number;
  y: number;
  height: number;
}): Promise<void> {
  await invoke("window_sit_report_seat", {
    seat_x: anchor.x,
    seat_y: anchor.y,
    height: anchor.height,
  });
}

/** Called when a drag of the avatar ends: stick to the topmost other app's
 *  window under the companion (or release when dropped on the desktop).
 *  Contact points let the host align either the pelvis (seated pose) or the
 *  lowest visible pixel (feet perch) with the target's top edge. */
export async function stickToWindowAtDrop(
  contacts: DropContacts,
): Promise<SittingStatus> {
  return invoke<SittingStatus>("window_sit_stick", {
    seat_x: contacts.seatX ?? null,
    seat_y: contacts.seatY ?? null,
    feet_y: contacts.feetY ?? null,
  });
}
