// Persistence for the browser-mode stage/background painted behind the main
// window. Mirrors window-prefs.ts: localStorage for the small prefs object and
// a `background-prefs-changed` broadcast (relayed by events.ts) so the settings
// window/page and the main window stay in sync.
//
// Scope: browser runs only. The desktop window is deliberately transparent so
// the companion floats over the user's desktop (and click-through over
// transparent pixels keeps working), so BackgroundLayer renders nothing under
// Tauri. See isBrowserMode().

import { emit } from "@tauri-apps/api/event";
import { isWebBridge } from "./web/bridge";

const STORE_KEY = "companion:background";

export type BackgroundMode = "none" | "solid" | "gradient" | "image" | "stage3d";

export type StagePresetId = "studio" | "neon" | "sunset" | "midnight";

export type ImageFit = "cover" | "contain" | "tile";

/** Optional GLB model shown on the 3D stage. */
export type StageModelPrefs = {
  source: "none" | "url" | "upload";
  url: string;
  /** Key in the background model store (see background-images.ts). */
  uploadId: string | null;
  /** Multiplier on the auto-fit size (1 = fitted to the stage). */
  scale: number;
  /** World-unit offsets applied after auto-fit. */
  offset: { x: number; y: number; z: number };
  /** Rotation in degrees applied after auto-fit. */
  rotation: { x: number; y: number; z: number };
};

export type BackgroundPrefs = {
  mode: BackgroundMode;
  /** Flat color for `solid`. */
  solid: string;
  gradient: { from: string; to: string; angle: number };
  image: {
    /** `url` uses the pasted link; `upload` uses the IndexedDB-stored blob. */
    source: "url" | "upload";
    url: string;
    /** Key in the background image store (see background-images.ts). */
    uploadId: string | null;
    fit: ImageFit;
    blur: number;
    dim: number;
  };
  stage3d: {
    preset: StagePresetId;
    /** 0-100: grid/spotlight strength. */
    intensity: number;
    showGrid: boolean;
    /** GLB scene rendered on the stage (empty = grid only). */
    model: StageModelPrefs;
  };
};

export const DEFAULT_BACKGROUND_PREFS: BackgroundPrefs = {
  mode: "gradient",
  solid: "#0b0718",
  gradient: { from: "#120a2a", to: "#030014", angle: 160 },
  image: { source: "url", url: "", uploadId: null, fit: "cover", blur: 0, dim: 25 },
  stage3d: {
    preset: "studio",
    intensity: 60,
    showGrid: true,
    model: {
      source: "none",
      url: "",
      uploadId: null,
      scale: 1,
      offset: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
    },
  },
};

/**
 * True when the page runs in a browser (web bridge or a plain dev tab) rather
 * than the native Tauri window. Same probe App.tsx uses for its settings
 * navigation: under the web bridge `__TAURI_INTERNALS__` is polyfilled, so the
 * bridge flag is checked first.
 */
export function isBrowserMode(): boolean {
  if (typeof window === "undefined") return false;
  return isWebBridge() || !("__TAURI_INTERNALS__" in window);
}

export function loadBackgroundPrefs(): BackgroundPrefs {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<BackgroundPrefs>;
      // Nested objects are merged field-wise so prefs saved before a new
      // option existed still load with defaults for it.
      return {
        ...DEFAULT_BACKGROUND_PREFS,
        ...p,
        gradient: { ...DEFAULT_BACKGROUND_PREFS.gradient, ...p.gradient },
        image: { ...DEFAULT_BACKGROUND_PREFS.image, ...p.image },
        stage3d: {
          ...DEFAULT_BACKGROUND_PREFS.stage3d,
          ...p.stage3d,
          model: {
            ...DEFAULT_BACKGROUND_PREFS.stage3d.model,
            ...p.stage3d?.model,
            offset: {
              ...DEFAULT_BACKGROUND_PREFS.stage3d.model.offset,
              ...p.stage3d?.model?.offset,
            },
            rotation: {
              ...DEFAULT_BACKGROUND_PREFS.stage3d.model.rotation,
              ...p.stage3d?.model?.rotation,
            },
          },
        },
      };
    }
  } catch {
    /* ignore */
  }
  return {
    ...DEFAULT_BACKGROUND_PREFS,
    gradient: { ...DEFAULT_BACKGROUND_PREFS.gradient },
    image: { ...DEFAULT_BACKGROUND_PREFS.image },
    stage3d: { ...DEFAULT_BACKGROUND_PREFS.stage3d },
  };
}

/** Persist and broadcast (under Tauri / the web bridge). The main window
 *  repaints on receiving the event; other windows just refresh their state. */
export function saveBackgroundPrefs(prefs: BackgroundPrefs): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    void emit("background-prefs-changed", prefs).catch((e) =>
      console.warn("background-prefs-changed emit failed", e),
    );
  }
}

/** Read-modify-write helper for single fields; broadcasts like save. */
export function updateBackgroundPrefs(patch: Partial<BackgroundPrefs>): BackgroundPrefs {
  const next = { ...loadBackgroundPrefs(), ...patch };
  saveBackgroundPrefs(next);
  return next;
}

/** CSS background for the pre-mount paint (index.html inline script mirrors
 *  this value) and as a placeholder while an image loads. */
export const STAGE_BASE_BACKGROUND =
  "linear-gradient(160deg, #120a2a 0%, #030014 100%)";

/** The background CSS for the flat modes (solid/gradient); null for modes
 *  rendered by dedicated layers (image, 3D stage) or turned off. */
export function backgroundCss(prefs: BackgroundPrefs): string | null {
  if (prefs.mode === "solid") return prefs.solid;
  if (prefs.mode === "gradient") {
    const { from, to, angle } = prefs.gradient;
    return `linear-gradient(${angle}deg, ${from}, ${to})`;
  }
  return null;
}
