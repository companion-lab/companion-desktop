// Shared helpers for the dynamic VRM avatar windows ("avatar-1", "avatar-2", …).
//
// Settings is the app's entry window; the Rust host opens one default avatar
// window at startup and creates additional windows on demand
// (`avatar_window_spawn`). Core helpers that used to target the single `main`
// window resolve either the current avatar window (when running inside one)
// or the lowest-numbered (primary) avatar window.

import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  getAllWebviewWindows,
  type WebviewWindow,
} from "@tauri-apps/api/webviewWindow";

export const AVATAR_PREFIX = "avatar-";

/** Numeric suffix of an `avatar-<n>` label (`n >= 1`), or null. */
export function avatarIndex(label: string): number | null {
  if (!label.startsWith(AVATAR_PREFIX)) return null;
  const rest = label.slice(AVATAR_PREFIX.length);
  if (!/^\d+$/.test(rest)) return null;
  const n = Number(rest);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

export function isAvatarWindowLabel(label: string): boolean {
  return avatarIndex(label) !== null;
}

/** Every open avatar window, ordered numerically (avatar-2 before avatar-10).
 *  Returns [] when window enumeration is unavailable (web bridge / browser). */
export async function getAllAvatarWindows(): Promise<WebviewWindow[]> {
  try {
    const wins = await getAllWebviewWindows();
    return wins
      .filter((w) => isAvatarWindowLabel(w.label))
      .sort(
        (a, b) => (avatarIndex(a.label) ?? 0) - (avatarIndex(b.label) ?? 0),
      );
  } catch {
    return [];
  }
}

/** The lowest-numbered avatar window, or null when no VRM window is open. */
export async function getPrimaryAvatarWindow(): Promise<WebviewWindow | null> {
  const wins = await getAllAvatarWindows();
  return wins[0] ?? null;
}

/** True when the current webview is the primary (lowest-numbered) avatar. */
export async function isPrimaryAvatarWindow(): Promise<boolean> {
  const current = getCurrentWindow();
  if (!isAvatarWindowLabel(current.label)) return false;
  const primary = await getPrimaryAvatarWindow();
  return primary?.label === current.label;
}
