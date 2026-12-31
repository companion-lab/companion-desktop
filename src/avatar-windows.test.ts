import { beforeEach, describe, expect, it, vi } from "vitest";

const getCurrentWindow = vi.fn();
const getAllWebviewWindows = vi.fn();

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => getCurrentWindow(),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getAllWebviewWindows: () => getAllWebviewWindows(),
}));

import {
  avatarIndex,
  getAllAvatarWindows,
  getPrimaryAvatarWindow,
  isAvatarWindowLabel,
  isPrimaryAvatarWindow,
} from "./avatar-windows";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("avatar label helpers", () => {
  it("parses avatar-<n> labels with n >= 1", () => {
    expect(avatarIndex("avatar-1")).toBe(1);
    expect(avatarIndex("avatar-12")).toBe(12);
    expect(avatarIndex("avatar-0")).toBeNull();
    expect(avatarIndex("avatar-")).toBeNull();
    expect(avatarIndex("avatar-x")).toBeNull();
    expect(avatarIndex("settings")).toBeNull();
    expect(avatarIndex("main")).toBeNull();
    expect(isAvatarWindowLabel("avatar-2")).toBe(true);
    expect(isAvatarWindowLabel("settings")).toBe(false);
  });

  it("enumerates only avatar windows and sorts them numerically", async () => {
    getAllWebviewWindows.mockResolvedValue([
      { label: "avatar-10" },
      { label: "settings" },
      { label: "avatar-2" },
      { label: "avatar-1" },
    ]);
    const wins = await getAllAvatarWindows();
    expect(wins.map((w) => w.label)).toEqual([
      "avatar-1",
      "avatar-2",
      "avatar-10",
    ]);
  });

  it("returns an empty list when window enumeration fails", async () => {
    getAllWebviewWindows.mockRejectedValue(new Error("web bridge"));
    expect(await getAllAvatarWindows()).toEqual([]);
  });

  it("resolves the lowest-numbered window as primary", async () => {
    getAllWebviewWindows.mockResolvedValue([
      { label: "avatar-10" },
      { label: "avatar-2" },
    ]);
    const primary = await getPrimaryAvatarWindow();
    expect(primary?.label).toBe("avatar-2");
  });

  it("is null when no avatar window is open", async () => {
    getAllWebviewWindows.mockResolvedValue([{ label: "settings" }]);
    expect(await getPrimaryAvatarWindow()).toBeNull();
  });

  it("detects whether the current window is the primary avatar", async () => {
    getAllWebviewWindows.mockResolvedValue([
      { label: "avatar-1" },
      { label: "avatar-2" },
    ]);
    getCurrentWindow.mockReturnValue({ label: "avatar-1" });
    expect(await isPrimaryAvatarWindow()).toBe(true);
    getCurrentWindow.mockReturnValue({ label: "avatar-2" });
    expect(await isPrimaryAvatarWindow()).toBe(false);
    getCurrentWindow.mockReturnValue({ label: "settings" });
    expect(await isPrimaryAvatarWindow()).toBe(false);
  });
});
