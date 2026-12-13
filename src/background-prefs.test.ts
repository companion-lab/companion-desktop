import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BACKGROUND_PREFS,
  backgroundCss,
  isBrowserMode,
  loadBackgroundPrefs,
  saveBackgroundPrefs,
} from "./background-prefs";

const { emitted } = vi.hoisted(() => ({
  emitted: [] as Array<{ event: string; payload: unknown }>,
}));

// saveBackgroundPrefs only emits under Tauri; the stubbed window below
// satisfies its `__TAURI_INTERNALS__` probe.
vi.mock("@tauri-apps/api/event", () => ({
  emit: (event: string, payload?: unknown) => {
    emitted.push({ event, payload });
    return Promise.resolve();
  },
}));

let store: Map<string, string>;

beforeEach(() => {
  store = new Map<string, string>();
  emitted.length = 0;
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
});

afterEach(() => vi.unstubAllGlobals());

describe("loadBackgroundPrefs", () => {
  it("returns defaults when nothing is stored", () => {
    expect(loadBackgroundPrefs()).toEqual(DEFAULT_BACKGROUND_PREFS);
  });

  it("merges stored values over nested defaults", () => {
    store.set(
      "companion:background",
      JSON.stringify({
        mode: "stage3d",
        stage3d: { preset: "neon", model: { source: "url", url: "https://x/stage.glb" } },
      }),
    );
    const p = loadBackgroundPrefs();
    expect(p.mode).toBe("stage3d");
    expect(p.stage3d.preset).toBe("neon");
    // Missing nested fields keep their defaults.
    expect(p.stage3d.intensity).toBe(DEFAULT_BACKGROUND_PREFS.stage3d.intensity);
    expect(p.stage3d.model).toEqual({
      ...DEFAULT_BACKGROUND_PREFS.stage3d.model,
      source: "url",
      url: "https://x/stage.glb",
    });
    expect(p.image).toEqual(DEFAULT_BACKGROUND_PREFS.image);
  });

  it("falls back to defaults on unparseable JSON", () => {
    store.set("companion:background", "{not json");
    expect(loadBackgroundPrefs()).toEqual(DEFAULT_BACKGROUND_PREFS);
  });
});

describe("saveBackgroundPrefs", () => {
  it("round-trips through storage", () => {
    saveBackgroundPrefs({ ...DEFAULT_BACKGROUND_PREFS, mode: "solid", solid: "#123456" });
    expect(loadBackgroundPrefs().solid).toBe("#123456");
  });

  it("broadcasts background-prefs-changed under Tauri", () => {
    saveBackgroundPrefs({ ...DEFAULT_BACKGROUND_PREFS, mode: "none" });
    expect(emitted).toEqual([
      {
        event: "background-prefs-changed",
        payload: { ...DEFAULT_BACKGROUND_PREFS, mode: "none" },
      },
    ]);
  });
});

describe("isBrowserMode", () => {
  it("is false in the native Tauri window", () => {
    expect(isBrowserMode()).toBe(false);
  });

  it("is true when the web bridge is installed", () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {}, __COMPANION_WEB_BRIDGE__: {} });
    expect(isBrowserMode()).toBe(true);
  });

  it("is true in a plain browser without Tauri internals", () => {
    vi.stubGlobal("window", {});
    expect(isBrowserMode()).toBe(true);
  });
});

describe("backgroundCss", () => {
  it("renders solid and gradient modes", () => {
    expect(
      backgroundCss({ ...DEFAULT_BACKGROUND_PREFS, mode: "solid", solid: "#abcdef" }),
    ).toBe("#abcdef");
    expect(
      backgroundCss({
        ...DEFAULT_BACKGROUND_PREFS,
        mode: "gradient",
        gradient: { from: "#000", to: "#fff", angle: 90 },
      }),
    ).toBe("linear-gradient(90deg, #000, #fff)");
  });

  it("returns null for layer-rendered modes", () => {
    expect(backgroundCss({ ...DEFAULT_BACKGROUND_PREFS, mode: "stage3d" })).toBeNull();
    expect(backgroundCss({ ...DEFAULT_BACKGROUND_PREFS, mode: "image" })).toBeNull();
    expect(backgroundCss({ ...DEFAULT_BACKGROUND_PREFS, mode: "none" })).toBeNull();
  });
});
