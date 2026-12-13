// Grouping/filtering for the Plugins settings tab. Pure so the ordering rules
// are testable without rendering: each plugin lands in exactly one group, by
// precedence, and the groups keep a fixed order.

import type { PluginInfo } from "./types";

export type PluginGroupId = "attention" | "updates" | "enabled" | "disabled";

export type PluginGroup = {
  id: PluginGroupId;
  label: string;
  plugins: PluginInfo[];
};

const GROUP_ORDER: PluginGroupId[] = [
  "attention",
  "updates",
  "enabled",
  "disabled",
];

const GROUP_LABELS: Record<PluginGroupId, string> = {
  attention: "Needs attention",
  updates: "Updates available",
  enabled: "Enabled",
  disabled: "Disabled",
};

/** Which group one plugin belongs to. A load error outranks everything (the
 *  plugin needs a look even if it also has an update), then an available
 *  update, then its enabled state. */
export function pluginGroup(
  plugin: PluginInfo,
  updates: Record<string, string>,
): PluginGroupId {
  if (plugin.loadError) return "attention";
  if (updates[plugin.id] !== undefined) return "updates";
  return plugin.enabled ? "enabled" : "disabled";
}

/** Search matches the plugin's identity, description and permissions,
 *  case-insensitively. An empty/whitespace query matches everything. */
export function matchesPluginQuery(plugin: PluginInfo, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return [plugin.id, plugin.name, plugin.description, ...plugin.permissions]
    .join(" ")
    .toLowerCase()
    .includes(q);
}

/** Filter by query, bucket by group, sort by name inside each group, and drop
 *  empty groups. */
export function groupPlugins(
  plugins: PluginInfo[],
  updates: Record<string, string>,
  query = "",
): PluginGroup[] {
  const buckets = new Map<PluginGroupId, PluginInfo[]>();
  for (const plugin of plugins) {
    if (!matchesPluginQuery(plugin, query)) continue;
    const id = pluginGroup(plugin, updates);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(plugin);
    else buckets.set(id, [plugin]);
  }
  return GROUP_ORDER.flatMap((id) => {
    const group = buckets.get(id);
    if (!group) return [];
    group.sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
    return [{ id, label: GROUP_LABELS[id], plugins: group }];
  });
}
