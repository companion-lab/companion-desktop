import { describe, expect, it } from "vitest";
import { groupPlugins, matchesPluginQuery, pluginGroup } from "./grouping";
import type { PluginInfo } from "./types";

function plugin(overrides: Partial<PluginInfo> & Pick<PluginInfo, "id">): PluginInfo {
  const base: PluginInfo = {
    id: overrides.id,
    name: overrides.id,
    version: "1.0.0",
    description: "",
    permissions: [],
    enabled: true,
    hasFrontend: false,
    hasBackend: false,
    backendLoaded: false,
    loadError: null,
    frontendPath: null,
    dir: `/plugins/${overrides.id}`,
    bundled: false,
    versionCheckUrl: null,
    updateUrl: null,
  };
  return { ...base, ...overrides };
}

describe("pluginGroup", () => {
  it("puts load errors in attention even when an update exists", () => {
    const p = plugin({ id: "chat", enabled: true, loadError: "boom" });
    expect(pluginGroup(p, { chat: "2.0.0" })).toBe("attention");
  });

  it("prefers an available update over the enabled state", () => {
    expect(pluginGroup(plugin({ id: "tts", enabled: true }), { tts: "2.0.0" })).toBe(
      "updates",
    );
  });

  it("splits the rest by enabled state", () => {
    expect(pluginGroup(plugin({ id: "a", enabled: true }), {})).toBe("enabled");
    expect(pluginGroup(plugin({ id: "b", enabled: false }), {})).toBe("disabled");
  });
});

describe("matchesPluginQuery", () => {
  const p = plugin({
    id: "calendar",
    name: "Calendar",
    description: "Events and reminders",
    permissions: ["network"],
  });

  it("matches id, name, description and permissions", () => {
    expect(matchesPluginQuery(p, "cal")).toBe(true);
    expect(matchesPluginQuery(p, "reminders")).toBe(true);
    expect(matchesPluginQuery(p, "NETWORK")).toBe(true);
  });

  it("treats an empty query as match-all and rejects misses", () => {
    expect(matchesPluginQuery(p, "   ")).toBe(true);
    expect(matchesPluginQuery(p, "nonexistent")).toBe(false);
  });
});

describe("groupPlugins", () => {
  it("orders groups, sorts by name, hides empty groups and filters by query", () => {
    const plugins = [
      plugin({ id: "z-enabled", name: "Zeta", enabled: true }),
      plugin({ id: "a-enabled", name: "Alpha", enabled: true }),
      plugin({ id: "off", name: "Off", enabled: false }),
      plugin({ id: "broken", name: "Broken", loadError: "nope" }),
      plugin({ id: "updated", name: "Updated" }),
    ];
    const groups = groupPlugins(plugins, { updated: "2.0.0" });
    expect(groups.map((g) => g.id)).toEqual([
      "attention",
      "updates",
      "enabled",
      "disabled",
    ]);
    expect(groups[2].plugins.map((p) => p.name)).toEqual(["Alpha", "Zeta"]);

    const filtered = groupPlugins(plugins, { updated: "2.0.0" }, "alpha");
    expect(filtered).toHaveLength(1);
    expect(filtered[0].id).toBe("enabled");
    expect(filtered[0].plugins.map((p) => p.id)).toEqual(["a-enabled"]);

    expect(groupPlugins(plugins, {}, "nothing-matches")).toEqual([]);
  });
});
