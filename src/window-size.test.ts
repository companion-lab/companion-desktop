import { beforeEach, describe, expect, it, vi } from "vitest";

const getCurrentWindow = vi.fn();
const getAllWebviewWindows = vi.fn();

vi.mock("@tauri-apps/api/dpi", () => ({
  LogicalSize: class {
    constructor(
      public width: number,
      public height: number,
    ) {}
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => getCurrentWindow(),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getAllWebviewWindows: () => getAllWebviewWindows(),
}));

import {
  applyWindowSize,
  MIN_WIDTH,
  MIN_HEIGHT,
  BASE_WIDTH,
  BASE_HEIGHT,
} from "./window-size";

function fakeWin(label: string) {
  return {
    label,
    setMinSize: vi.fn().mockResolvedValue(undefined),
    setSize: vi.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getAllWebviewWindows.mockResolvedValue([]);
});

describe("applyWindowSize", () => {
  it("resizes only the current window when running inside an avatar window", async () => {
    const win = fakeWin("avatar-2");
    getCurrentWindow.mockReturnValue(win);
    await applyWindowSize({ width: 600, height: 900 });
    expect(win.setMinSize).toHaveBeenCalledWith(
      expect.objectContaining({ width: MIN_WIDTH, height: MIN_HEIGHT }),
    );
    expect(win.setSize).toHaveBeenCalledWith(
      expect.objectContaining({ width: 600, height: 900 }),
    );
    expect(getAllWebviewWindows).not.toHaveBeenCalled();
  });

  // The Settings window is separate; the slider resizes every spawned avatar.
  it("resizes every avatar window when called from Settings", async () => {
    const one = fakeWin("avatar-1");
    const two = fakeWin("avatar-2");
    getCurrentWindow.mockReturnValue({ label: "settings" });
    getAllWebviewWindows.mockResolvedValue([one, two, { label: "settings" }]);
    await applyWindowSize({ width: 600, height: 900 });
    expect(one.setSize).toHaveBeenCalled();
    expect(two.setSize).toHaveBeenCalled();
  });

  it("silently no-ops when no avatar window is open", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    getCurrentWindow.mockReturnValue({ label: "settings" });
    getAllWebviewWindows.mockResolvedValue([{ label: "settings" }]);
    await expect(
      applyWindowSize({ width: 600, height: 900 }),
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // A silent reject here looks exactly like the GTK min-size bug this guards
  // against, so the failure is logged rather than swallowed.
  it("logs but does not throw when the platform rejects the resize", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const win = fakeWin("avatar-1");
    win.setSize.mockRejectedValue(new Error("gtk refused"));
    getCurrentWindow.mockReturnValue(win);
    await expect(
      applyWindowSize({ width: 600, height: 900 }),
    ).resolves.toBeUndefined();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("scale constants", () => {
  it("derives the minimum size from the base size and min scale", () => {
    expect(MIN_WIDTH).toBe(Math.round(BASE_WIDTH * 0.5));
    expect(MIN_HEIGHT).toBe(Math.round(BASE_HEIGHT * 0.5));
  });
});
