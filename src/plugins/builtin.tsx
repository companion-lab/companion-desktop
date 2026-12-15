// Core contributions: the built-in settings tabs and sections registered
// through the exact same API plugins use. The settings page renders purely
// from the registry, which is what makes plugin overrides possible.
//
// Every feature menu now lives with its owning plugin: the vrm plugin owns
// the Model / Motion & Emotion / Graphics tabs AND the idle-mixer section
// (its engine owns the mixer), chat owns Connection (its api card plus the
// stt/tts cloud endpoint sections render there keyed by tabId), and
// mcp/alarms/calendar own their name-sake tabs. Core keeps only the tabs
// that are genuinely host-level:
//
// Section ids are the override contract for `replaceSection`:
//   general.windowSize
//   general.window
//   general.startup
//   web.web
//   logs.logs
//   plugins.plugins
//   about.update
// (Feature-owned General-tab ids: general.persona → chat plugin,
// general.voiceInput → stt plugin. The chat box show/hide is not a section —
// the chat plugin exposes it as a main-window context-menu item.)

import { memo } from "react";
import type { SettingsTabContribution } from "./types";
import { registerSection, registerTab } from "./registry";
import { useSettingsState } from "./settings-context";
import { PluginsSection } from "./PluginsSection";
import { WindowSizeSection } from "../ui/organisms/WindowSizeSection";
import { WindowBehaviorSection } from "../ui/organisms/WindowBehaviorSection";
import { StartupSection } from "../ui/organisms/StartupSection";
import { UpdateSection } from "../ui/organisms/UpdateSection";
import { WebAppSection } from "../ui/organisms/WebAppSection";
import { LogsSection } from "../ui/organisms/LogsSection";
import { AppearanceSection } from "../ui/organisms/AppearanceSection";
import { isBrowserMode } from "../background-prefs";

// Settings state lives at the page level, so any keystroke in any field
// re-renders the whole page. Memoize every section so a change only
// re-renders the section it belongs to.
const WindowSizeSectionM = memo(WindowSizeSection);
const WindowBehaviorSectionM = memo(WindowBehaviorSection);
const AppearanceSectionM = memo(AppearanceSection);

// Bridge components: organisms stay prop-driven; these pull state from the
// settings context so core and plugin sections share one contract.
function WindowSizeViaContext() {
  const s = useSettingsState();
  return <WindowSizeSectionM winSize={s.winSize} onChange={s.setWinSize} />;
}

function WindowBehaviorViaContext() {
  const s = useSettingsState();
  return <WindowBehaviorSectionM winPrefs={s.winPrefs} onChange={s.setWinPrefs} />;
}

function AppearanceViaContext() {
  const s = useSettingsState();
  return <AppearanceSectionM bgPrefs={s.bgPrefs} onChange={s.setBgPrefs} />;
}

const CORE_TABS: (SettingsTabContribution & { order: number })[] = [
  {
    id: "general",
    label: "General",
    group: "Avatar",
    order: 10,
    desc: "Companion identity, main-window size and behavior.",
    icon: ({ className }) => (
      <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
    ),
  },
  {
    id: "web",
    label: "Web",
    group: "System",
    order: 45,
    desc: "Browser access to this companion: URLs, port, password, LAN.",
    icon: ({ className }) => (
      <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" /><path d="M2 12h20" /></svg>
    ),
  },
  {
    id: "plugins",
    label: "Plugins",
    group: "System",
    order: 40,
    desc: "Installed plugins, permissions, and enable/disable.",
    icon: ({ className }) => (
      <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84-.504-1.02-.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z" /></svg>
    ),
  },
  {
    id: "logs",
    label: "Logs",
    group: "System",
    order: 44,
    desc: "Console output from the app and every plugin.",
    icon: ({ className }) => (
      <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" /></svg>
    ),
  },
  {
    id: "about",
    label: "About",
    group: "System",
    order: 50,
    desc: "App version and software updates.",
    icon: ({ className }) => (
      <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" /></svg>
    ),
  },
];

// Browser-only tab: the desktop window is deliberately transparent over the
// user's desktop, so a stage background only makes sense for the web version.
const APPEARANCE_TAB: SettingsTabContribution & { order: number } = {
  id: "appearance",
  label: "Appearance",
  group: "Avatar",
  order: 15,
  desc: "Stage and background behind the companion (browser version).",
  icon: ({ className }) => (
    <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-4.35-4.35a1.7 1.7 0 0 0-2.4 0L4 21" /></svg>
  ),
};

type SectionDef = {
  id: string;
  tabId: string;
  component: React.ComponentType;
};

// Tab bodies are assembled from sections (see SettingsPage). Core sections
// sit in the order-100 band; plugin "top" contributions default to 50
// (render above) and "bottom" to 150 (render below) — see api.ts.
const CORE_SECTIONS: SectionDef[] = [
  { id: "general.windowSize", tabId: "general", component: WindowSizeViaContext },
  { id: "general.window", tabId: "general", component: WindowBehaviorViaContext },
  { id: "web.web", tabId: "web", component: WebAppSection },
  { id: "logs.logs", tabId: "logs", component: LogsSection },
  { id: "plugins.plugins", tabId: "plugins", component: PluginsSection },
  { id: "about.update", tabId: "about", component: UpdateSection },
];

let registered = false;

/** Idempotent: registers the built-in settings tabs/sections. */
export function registerBuiltinContributions(): void {
  if (registered) return;
  registered = true;
  for (const tab of CORE_TABS) {
    registerTab("core", tab);
  }
  for (const section of CORE_SECTIONS) {
    registerSection("core", {
      id: section.id,
      tabId: section.tabId,
      slot: "top",
      order: 100,
      component: section.component,
    });
  }
  // Desktop only: an OS login item (LaunchAgent / Windows startup entry /
  // Linux autostart .desktop) is meaningless in a browser tab, and the
  // autostart_* commands have no web-bridge implementation. Same order-100
  // band as CORE_SECTIONS; stable registration order places it after the
  // General tab's Window Size / Window Behavior sections.
  if (!isBrowserMode()) {
    registerSection("core", {
      id: "general.startup",
      tabId: "general",
      slot: "top",
      order: 100,
      component: StartupSection,
    });
  }
  // Browser runs only: nothing to style in the transparent desktop window.
  if (isBrowserMode()) {
    registerTab("core", APPEARANCE_TAB);
    registerSection("core", {
      id: "appearance.background",
      tabId: "appearance",
      slot: "top",
      order: 100,
      component: AppearanceViaContext,
    });
  }
}
