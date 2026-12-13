// Visual presets for the browser-mode 3D stage (see Stage3D.tsx). Pure data so
// the settings UI can render swatches without loading Three.js.

import type { StagePresetId } from "../../background-prefs";

export type StagePreset = {
  id: StagePresetId;
  label: string;
  /** Sky gradient, top to horizon. */
  sky: [string, string];
  /** Fog / horizon color blending the floor into the sky. */
  fog: string;
  /** Grid line color. */
  grid: string;
  /** Spotlight cone and floor glow color. */
  spot: string;
};

export const STAGE_PRESETS: Record<StagePresetId, StagePreset> = {
  studio: {
    id: "studio",
    label: "Studio",
    sky: ["#0b0718", "#241640"],
    fog: "#0b0718",
    grid: "#8b5cf6",
    spot: "#e9d5ff",
  },
  neon: {
    id: "neon",
    label: "Neon Grid",
    sky: ["#030014", "#0a1a3a"],
    fog: "#030014",
    grid: "#22d3ee",
    spot: "#a855f7",
  },
  sunset: {
    id: "sunset",
    label: "Sunset Stage",
    sky: ["#1a0b2e", "#5b1d3d"],
    fog: "#1a0b2e",
    grid: "#fb7185",
    spot: "#fdba74",
  },
  midnight: {
    id: "midnight",
    label: "Midnight",
    sky: ["#020617", "#0f172a"],
    fog: "#020617",
    grid: "#3b82f6",
    spot: "#93c5fd",
  },
};

export const STAGE_PRESET_LIST: StagePreset[] = [
  STAGE_PRESETS.studio,
  STAGE_PRESETS.neon,
  STAGE_PRESETS.sunset,
  STAGE_PRESETS.midnight,
];

/** CSS sky gradient for previews (and the canvas backdrop). */
export function stageCss(preset: StagePreset): string {
  return `linear-gradient(180deg, ${preset.sky[0]} 0%, ${preset.sky[1]} 58%, ${preset.fog} 100%)`;
}
