// Settings UI for the plugin system itself: lists discovered plugins in
// state groups with enable/disable, permissions, and load errors; supports
// importing a plugin from a .zip archive and updating one or all plugins to
// their newest release. Dogfoods the same contribution API as everything else
// (registered in builtin.tsx).

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { SectionCard } from "../ui/molecules/SectionCard";
import { Button, Switch } from "../ui/atoms";
import { ConfirmModal } from "../ui/molecules/ConfirmModal";
import { ContextMenu } from "../ui/organisms/ContextMenu";
import { disablePlugins, enablePlugin } from "./host";
import { groupPlugins } from "./grouping";
import type { PluginInfo, PluginUpdateInfo } from "./types";
import "./PluginsSection.css";

// Payloads of the update flow's progress/failure events (Rust mirrors in
// plugin_host/update.rs).
type UpdateProgressPayload = {
  pluginId: string;
  received: number;
  total: number | null;
};
type UpdateFailedPayload = { pluginId: string; message: string };
type ImportFailedPayload = { message: string };

// One planned update: the version to install and the version being replaced.
// Completion detection compares the plugin list's version against the one we
// started from, so an unrelated plugins-changed broadcast (e.g. a toggle from
// another window) can't retire an in-flight download.
type QueuedUpdate = { pluginId: string; target: string; fromVersion: string };

// Auto-check throttling: the newest-version map is persisted so re-entering
// the Plugins tab inside the TTL doesn't re-hit every check URL. Short TTL —
// the checks go through GitHub's website redirect route, which has no API
// rate limit; the cache only smooths rapid tab flips.
const UPDATES_CACHE_KEY = "companion-plugin-updates";
const UPDATES_CACHE_TTL = 5 * 60 * 1000;
type UpdatesCache = { checkedAt: number; latest: Record<string, string> };

/** Drop one plugin's entry from the persisted check cache. Called when its
 *  update lands: without this, a reset remounts the tab, hydrates the stale
 *  "latest" version and shows the Update button again for an up-to-date
 *  plugin until the TTL expires. */
function forgetCachedUpdate(pluginId: string): void {
  try {
    const raw = localStorage.getItem(UPDATES_CACHE_KEY);
    if (!raw) return;
    const cache = JSON.parse(raw) as UpdatesCache | null;
    if (!cache?.latest || !(pluginId in cache.latest)) return;
    delete cache.latest[pluginId];
    localStorage.setItem(UPDATES_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Storage quirks must not break the update flow.
  }
}

/** Button text while a package downloads: percentage when the server sent a
 *  Content-Length, indeterminate spinner text otherwise. Capped at 99% — 100%
 *  is the import landing, signaled by plugins-changed. */
function updateButtonLabel(
  progress?: { received: number; total: number | null },
): string {
  if (progress?.total) {
    return `Updating ${Math.min(99, Math.round((progress.received / progress.total) * 100))}%`;
  }
  return "Updating…";
}

/** Download percentage for the row progress bar, or null when the server
 *  did not send a Content-Length (indeterminate animation). */
function updatePercent(
  progress?: { received: number; total: number | null },
): number | null {
  if (!progress?.total) return null;
  return Math.min(99, Math.round((progress.received / progress.total) * 100));
}

export function PluginsSection() {
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PluginInfo | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Row overflow menu (Delete lives there instead of a third text button).
  const [menu, setMenu] = useState<{
    plugin: PluginInfo;
    x: number;
    y: number;
  } | null>(null);
  // Enable/disable/delete/restore persist immediately and apply to the open
  // windows right away; the reload (both webviews, clean state) is deferred
  // so several plugins can be changed before one reset. The count is a rough
  // "how much is waiting" signal for the banner.
  const [pendingRestart, setPendingRestart] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  // plugin id → newest version a check found (only when newer than installed).
  const [updates, setUpdates] = useState<Record<string, string>>({});
  const [checking, setChecking] = useState(false);
  // Last check's failure message (null = no failure). The check is otherwise
  // quiet, which left a missing Update button with no explanation.
  const [checkError, setCheckError] = useState<string | null>(null);
  // When a check finished successfully (null = none yet), so an empty result
  // can say "Up to date" instead of looking like nothing happened.
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  // Plugins with an update in flight or queued (Update all runs them one at a
  // time; the active one's download progress streams through updateProgress).
  const [updatingIds, setUpdatingIds] = useState<string[]>([]);
  const [updateProgress, setUpdateProgress] = useState<
    Record<string, { received: number; total: number | null }>
  >({});
  // Restore/import finish asynchronously on the Rust side (their commands
  // return before the work does); these flags clear the spinner state when
  // the completion event arrives. Frontend activation for freshly installed
  // plugins is handled by the host's plugins-changed sync in every window.
  const restoreFollowUpRef = useRef(false);
  const importRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // The auto-check on section open runs once per mount; manual checks via the
  // toolbar button re-run it on demand.
  const autoCheckDoneRef = useRef(false);
  // Update queue: the row button and "Update all" both run through it — one
  // download at a time, because each import replaces the plugin package on
  // disk and reloads its backend (parallel imports would race). The queue
  // controller only touches refs + state setters, so the mount-time event
  // listeners reach it through beginUpdateRef without going stale.
  const activeUpdateRef = useRef<QueuedUpdate | null>(null);
  const updateQueueRef = useRef<QueuedUpdate[]>([]);
  // Batch size of the running Update-all, for its "Updating 2/3…" label; 0
  // when no batch is running (single-row updates don't set it).
  const updateAllTotalRef = useRef(0);
  const beginUpdateRef = useRef<(entry: QueuedUpdate) => void>(() => {});

  const refresh = useCallback(async () => {
    try {
      setPlugins(await invoke<PluginInfo[]>("plugin_list"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /** Drop one plugin's live download-progress entry (completion/failure). */
  const clearUpdateProgress = useCallback((pluginId: string) => {
    setUpdateProgress((prev) => {
      if (!(pluginId in prev)) return prev;
      const next = { ...prev };
      delete next[pluginId];
      return next;
    });
  }, []);

  /** Background-fetch the newest version of every plugin that declares a
   *  versionCheckUrl. Runs automatically when the section mounts, and again
   *  from the toolbar button; failures stay quiet (console only) so a flaky
   *  network never nags. */
  const runUpdateCheck = useCallback(async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const results = await invoke<PluginUpdateInfo[]>("plugin_check_updates");
      const latest: Record<string, string> = {};
      for (const r of results) {
        if (r.error) {
          console.warn(
            `[plugins] update check failed for ${r.pluginId}: ${r.error}`,
          );
          continue;
        }
        if (r.updateAvailable && r.latestVersion) {
          latest[r.pluginId] = r.latestVersion;
        }
      }
      setUpdates(latest);
      setCheckedAt(Date.now());
      // Best-effort cache; storage quirks (private mode) must not break the
      // check itself.
      try {
        localStorage.setItem(
          UPDATES_CACHE_KEY,
          JSON.stringify({ checkedAt: Date.now(), latest }),
        );
      } catch {
        // ignore
      }
    } catch (e) {
      console.warn("[plugins] update check failed:", e);
      setCheckError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  }, []);

  /** Manual check from the toolbar: drop the throttle cache so a stale empty
   *  result can't hide an available release for the TTL. */
  const checkNow = useCallback(() => {
    try {
      localStorage.removeItem(UPDATES_CACHE_KEY);
    } catch {
      // ignore
    }
    void runUpdateCheck();
  }, [runUpdateCheck]);

  /** Queue one plugin's update (row button path): it starts immediately when
   *  no download is active — the queue controller runs one at a time. */
  const startUpdate = useCallback((plugin: PluginInfo, target: string) => {
    beginUpdateRef.current({
      pluginId: plugin.id,
      target,
      fromVersion: plugin.version,
    });
  }, []);

  /** Update every plugin with an available release, one at a time: downloads
   *  are sequential so each import lands alone (import_archive replaces the
   *  package and reloads the backend — parallel imports would race). */
  const startUpdateAll = useCallback(() => {
    if (plugins === null || activeUpdateRef.current !== null) return;
    const entries: QueuedUpdate[] = [];
    for (const p of plugins) {
      const target = updates[p.id];
      if (target !== undefined) {
        entries.push({ pluginId: p.id, target, fromVersion: p.version });
      }
    }
    if (entries.length === 0) return;
    updateAllTotalRef.current = entries.length;
    updateQueueRef.current = entries.slice(1);
    setUpdatingIds(entries.map((e) => e.pluginId));
    beginUpdateRef.current(entries[0]);
  }, [plugins, updates]);

  // The section remounts on every visit to the Plugins tab, so this fetches
  // the update status in the background on each entry: hydrate from the cache
  // while it is fresh, otherwise go to the wire.
  useEffect(() => {
    if (plugins === null || autoCheckDoneRef.current) return;
    autoCheckDoneRef.current = true;
    let cache: UpdatesCache | null = null;
    try {
      cache = JSON.parse(
        localStorage.getItem(UPDATES_CACHE_KEY) ?? "null",
      ) as UpdatesCache | null;
    } catch {
      cache = null;
    }
    if (
      cache &&
      typeof cache.checkedAt === "number" &&
      cache.latest &&
      typeof cache.latest === "object" &&
      Date.now() - cache.checkedAt < UPDATES_CACHE_TTL
    ) {
      // Ignore entries that no longer describe a newer release: an update
      // installed since the cache was written must not resurrect its badge.
      const installed = new Map(plugins.map((p) => [p.id, p.version]));
      setUpdates(
        Object.fromEntries(
          Object.entries(cache.latest).filter(
            ([id, latest]) => installed.get(id) !== latest,
          ),
        ),
      );
      return;
    }
    void runUpdateCheck();
  }, [plugins, runUpdateCheck]);

  useEffect(() => {
    void refresh();

    /** Install one update: mark it active, show its spinner, fire the command.
     *  The command returns before the download does — completion arrives
     *  through events (plugins-changed on success, plugin-update-failed on
     *  failure). Plain functions so the pair can call each other. */
    function beginUpdate(entry: QueuedUpdate) {
      activeUpdateRef.current = entry;
      setUpdatingIds((prev) =>
        prev.includes(entry.pluginId) ? prev : [...prev, entry.pluginId],
      );
      setUpdateProgress((prev) => ({
        ...prev,
        [entry.pluginId]: { received: 0, total: null },
      }));
      setError(null);
      invoke("plugin_update", {
        plugin_id: entry.pluginId,
        latest_version: entry.target,
      }).catch((e) => {
        // Command-level rejection (rare — IPC failure): the same finish path
        // as a failed download, so a batch keeps moving.
        finishActiveUpdate(e instanceof Error ? e.message : String(e));
      });
    }
    beginUpdateRef.current = beginUpdate;

    /** Retire the active update (null message = success) and start the next
     *  queued one. A failed update doesn't abort an Update-all batch: the
     *  error line reports it and the remaining plugins still install. */
    function finishActiveUpdate(message: string | null) {
      const active = activeUpdateRef.current;
      activeUpdateRef.current = null;
      if (!active) return;
      if (message) {
        setError(`Updating ${active.pluginId} failed: ${message}`);
      } else {
        setPendingCount((n) => n + 1);
        forgetCachedUpdate(active.pluginId);
      }
      setUpdatingIds((prev) => prev.filter((id) => id !== active.pluginId));
      clearUpdateProgress(active.pluginId);
      const next = updateQueueRef.current.shift();
      if (next) {
        beginUpdate(next);
      } else {
        updateAllTotalRef.current = 0;
      }
    }

    const un = listen<PluginInfo[]>("plugins-changed", (e) => {
      setPlugins(e.payload);
      setPendingRestart(true);
      // Restore/import run in the background on the Rust side and signal
      // completion through this event: clear the spinner state here.
      if (restoreFollowUpRef.current) {
        restoreFollowUpRef.current = false;
        setRestoring(false);
        setPendingCount((n) => n + 1);
      } else if (importRef.current) {
        importRef.current = false;
        setImporting(false);
        setPendingCount((n) => n + 1);
      }
      // An update's import lands through this broadcast: complete the active
      // update only when the target plugin's version actually changed — an
      // unrelated broadcast (a toggle from another window) must not retire an
      // in-flight download. Then the queue controller starts the next one.
      const active = activeUpdateRef.current;
      if (active) {
        const updated = e.payload.find((p) => p.id === active.pluginId);
        if (updated && updated.version !== active.fromVersion) {
          finishActiveUpdate(null);
        }
      }
      // Retire any "newer version" badge the update satisfied.
      setUpdates((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const p of e.payload) {
          if (next[p.id] === p.version) {
            delete next[p.id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
    const unProgress = listen<UpdateProgressPayload>(
      "plugin-update-progress",
      (e) => {
        setUpdateProgress((prev) => ({
          ...prev,
          [e.payload.pluginId]: {
            received: e.payload.received,
            total: e.payload.total,
          },
        }));
      },
    );
    const unFailed = listen<UpdateFailedPayload>(
      "plugin-update-failed",
      (e) => {
        // Only the active update can fail here (queued entries haven't
        // started downloading); ignore anything else, e.g. a stale event.
        if (activeUpdateRef.current?.pluginId === e.payload.pluginId) {
          finishActiveUpdate(e.payload.message);
        }
      },
    );
    const unImportFailed = listen<ImportFailedPayload>(
      "plugin-import-failed",
      (e) => {
        if (importRef.current) {
          importRef.current = false;
          setImporting(false);
        }
        setError(`Import failed: ${e.payload.message}`);
      },
    );
    return () => {
      for (const p of [un, unProgress, unFailed, unImportFailed]) {
        void p.then(
          (fn) => fn(),
          () => {},
        );
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Reload both webviews so every deferred change applies from a clean
   *  state (Process restart via restart_app doesn't work in dev mode, so we
   *  reload the webviews via an event instead). */
  const resetApp = useCallback(async () => {
    setPendingCount(0);
    setPendingRestart(false);
    await emit("app-reload", null);
    setTimeout(() => window.location.reload(), 100);
  }, []);

  const toggle = useCallback(
    async (plugin: PluginInfo) => {
      setBusy(plugin.id);
      setError(null);
      try {
        const next = !plugin.enabled;
        await invoke("plugin_set_enabled", {
          plugin_id: plugin.id,
          enabled: next,
        });
        // Apply the frontend change live: activate the bundle on enable, drop
        // its contributions on disable. Backends keep running until reset.
        if (next) {
          if (plugin.hasFrontend) await enablePlugin(plugin.id, true);
        } else {
          disablePlugins([plugin.id]);
        }
        await refresh();
        setPendingRestart(true);
        setPendingCount((n) => n + 1);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const onImportFile = useCallback(
    async (file: File) => {
      setImporting(true);
      setError(null);
      try {
        // Send the raw bytes as the IPC request body instead of a base64 data
        // URL: the JSON/base64 path multiplies a large package's memory several
        // times over in the webview and dies with "Out of memory" on ~400 MB
        // plugin zips.
        const bytes = await file.arrayBuffer();
        // Fire-and-forget on the Rust side: the command returns before the
        // import finishes, and the plugins-changed event completes the flow
        // (frontend activation + pending-restart flag).
        importRef.current = true;
        await invoke("plugin_import_archive", new Uint8Array(bytes));
        await refresh();
      } catch (e) {
        importRef.current = false;
        setImporting(false);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    },
    [refresh],
  );

  const confirmDelete = useCallback(async () => {
    if (!pendingDelete) return;
    setDeleting(pendingDelete.id);
    setError(null);
    try {
      await invoke("plugin_delete", { plugin_id: pendingDelete.id });
      // Drop the deleted plugin's live contributions; its backend keeps
      // running until the next reset (backends are never unloaded).
      disablePlugins([pendingDelete.id]);
      setPendingDelete(null);
      await refresh();
      setPendingRestart(true);
      setPendingCount((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDeleting(null);
    }
  }, [pendingDelete, refresh]);

  const restoreBundled = useCallback(async () => {
    setRestoring(true);
    setError(null);
    try {
      // Fire-and-forget on the Rust side: the command returns before the
      // restore finishes, and the plugins-changed event completes the flow
      // (frontend activation + pending-restart flag).
      restoreFollowUpRef.current = true;
      await invoke("plugin_restore_bundled");
      await refresh();
    } catch (e) {
      restoreFollowUpRef.current = false;
      setRestoring(false);
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [refresh]);

  if (plugins === null) {
    return (
      <SectionCard title="Plugins">
        {error ? (
          <div className="st-plugins-error" role="alert">
            <span>{error}</span>
          </div>
        ) : (
          <div className="plugin-list" aria-busy="true" aria-label="Loading plugins">
            {[0, 1, 2].map((i) => (
              <div key={i} className="plugin-skeleton" />
            ))}
          </div>
        )}
      </SectionCard>
    );
  }

  const groups = groupPlugins(plugins, updates, query);

  // Plugins with an available release right now (drives the Update all
  // button).
  const updateAllCount = plugins.filter((p) => updates[p.id] !== undefined)
    .length;
  // Update-all label: batch progress ("Updating 2/3…") while a batch runs,
  // the plain call-to-action with the count otherwise.
  const updateAllTotal = updateAllTotalRef.current;
  const updateAllLabel =
    updateAllTotal > 0 && updatingIds.length > 0
      ? `Updating ${Math.min(updateAllTotal - updatingIds.length + 1, updateAllTotal)}/${updateAllTotal}…`
      : `Update all (${updateAllCount})`;

  return (
    <SectionCard
      title="Plugins"
      badge={
        query.trim() !== ""
          ? `${groups.reduce((n, g) => n + g.plugins.length, 0)} / ${plugins.length}`
          : `${plugins.length}`
      }
    >
      {pendingRestart && (
        <div className="st-plugins-pending" role="status">
          <span className="st-plugins-pending-icon" aria-hidden>
            ⟳
          </span>
          <span className="st-plugins-pending-text">
            <strong>
              {pendingCount > 0
                ? `${pendingCount} change${pendingCount === 1 ? "" : "s"} pending`
                : "Plugin changes pending"}
            </strong>{" "}
            Reset to apply them from a clean state. Backends fully unload on
            the next launch.
          </span>
          <Button variant="primary" onClick={() => void resetApp()}>
            Reset now
          </Button>
        </div>
      )}
      {error && (
        <div className="st-plugins-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="st-plugins-error-dismiss"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
          >
            ×
          </button>
        </div>
      )}
      {/* Toolbar: a full-width search line, then a dedicated action bar in
          reading order (import, update, check, restore). */}
      <div className="st-plugins-toolbar">
        {plugins.length > 0 && (
          <div className="st-search">
            <input
              type="text"
              value={query}
              placeholder="Search plugins…"
              aria-label="Search plugins"
              onChange={(e) => setQuery(e.target.value)}
            />
            {query !== "" && (
              <button
                type="button"
                className="st-search-clear"
                aria-label="Clear search"
                onClick={() => setQuery("")}
              >
                ×
              </button>
            )}
          </div>
        )}
      </div>
      <div className="st-plugins-actions">
        <input
          ref={fileInputRef}
          type="file"
          accept=".zip,application/zip"
          style={{ display: "none" }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void onImportFile(f);
          }}
        />
        <Button
          variant="primary"
          disabled={importing}
          onClick={() => fileInputRef.current?.click()}
        >
          {importing ? "Importing…" : "Import plugin…"}
        </Button>
        {updateAllCount > 0 && (
          <Button
            variant="secondary"
            disabled={importing || restoring || updatingIds.length > 0}
            onClick={startUpdateAll}
            title={`Install every available plugin update (${updateAllCount} plugins)`}
          >
            {updateAllLabel}
          </Button>
        )}
        {plugins.length > 0 && (
          <div className="plugin-check-group">
            <Button
              variant="secondary"
              disabled={checking}
              onClick={checkNow}
              title="Check every plugin for a newer release (bypasses the 5-minute cache)"
            >
              {checking ? "Checking…" : "Check for updates"}
            </Button>
            {checkError ? (
              <span
                className="plugin-check-status plugin-check-failed"
                title={checkError}
              >
                Update check failed
              </span>
            ) : !checking && checkedAt !== null && updateAllCount === 0 ? (
              <span className="plugin-check-status">Up to date</span>
            ) : null}
          </div>
        )}
        <Button
          variant="ghost"
          disabled={restoring}
          onClick={() => void restoreBundled()}
          title="Reinstall any bundled features you uninstalled"
        >
          {restoring ? "Restoring…" : "Restore bundled features"}
        </Button>
      </div>
      {plugins.length === 0 ? (
        <p className="st-hint">
          No plugins installed. Click <strong>Import plugin…</strong> to load a
          <code>.zip</code> plugin package, or drop one into the{" "}
          <code>plugins</code> folder in the app data directory and reload.
        </p>
      ) : groups.length === 0 ? (
        <p className="st-hint">
          No plugins match <strong>"{query.trim()}"</strong>.
        </p>
      ) : (
        groups.map((group) => (
          <div className="plugin-group" key={group.id}>
            <div className="plugin-group-head">
              <span className="plugin-group-label">{group.label}</span>
              <span className="plugin-group-count">{group.plugins.length}</span>
            </div>
            <div className="plugin-list">
              {group.plugins.map((p) => {
                const updating = updatingIds.includes(p.id);
                const percent = updating
                  ? updatePercent(updateProgress[p.id])
                  : null;
                return (
                  <div
                    key={p.id}
                    className={`plugin-row${p.enabled ? "" : " plugin-row-disabled"}${updating ? " plugin-row-updating" : ""}${p.loadError ? " plugin-row-error" : ""}`}
                  >
                    <div className="plugin-info">
                      <div className="plugin-title">
                        <span
                          className={`plugin-status-dot${p.loadError ? " plugin-status-dot-error" : p.enabled ? " plugin-status-dot-on" : ""}`}
                          aria-hidden
                        />
                        <span className="plugin-name">{p.name}</span>
                        <span className="plugin-version">v{p.version}</span>
                        {updates[p.id] && (
                          <span
                            className="st-card-badge plugin-badge-update"
                            title={`Newest release: v${updates[p.id]}`}
                          >
                            → v{updates[p.id]}
                          </span>
                        )}
                        {p.bundled && (
                          <span
                            className="st-card-badge"
                            title="Ships with the app — can be restored after Delete"
                          >
                            bundled
                          </span>
                        )}
                      </div>
                      {p.description && (
                        <div className="plugin-desc" title={p.description}>
                          {p.description}
                        </div>
                      )}
                      {(p.permissions.length > 0 || p.hasBackend) && (
                        <div className="plugin-meta">
                          {p.permissions.map((perm) => (
                            <span key={perm} className="plugin-perm">
                              {perm}
                            </span>
                          ))}
                          {p.hasBackend && (
                            <span
                              className={`plugin-backend${p.backendLoaded ? "" : " plugin-backend-off"}`}
                            >
                              {p.backendLoaded ? "backend loaded" : "backend off"}
                            </span>
                          )}
                        </div>
                      )}
                      {p.loadError && (
                        <div className="plugin-error" role="alert">
                          Backend failed to load: {p.loadError}
                        </div>
                      )}
                      {updating && (
                        <div className="plugin-progress" aria-hidden>
                          <div
                            className={`plugin-progress-bar${percent === null ? " plugin-progress-indeterminate" : ""}`}
                            style={
                              percent === null
                                ? undefined
                                : { width: `${percent}%` }
                            }
                          />
                        </div>
                      )}
                    </div>
                    <div className="plugin-actions">
                      {updates[p.id] && (
                        <Button
                          variant="primary"
                          disabled={updatingIds.length > 0}
                          aria-label={`Update ${p.name} to v${updates[p.id]}`}
                          onClick={() => startUpdate(p, updates[p.id])}
                        >
                          {updating
                            ? activeUpdateRef.current?.pluginId === p.id
                              ? updateButtonLabel(updateProgress[p.id])
                              : "Queued…"
                            : "Update"}
                        </Button>
                      )}
                      <Switch
                        checked={p.enabled}
                        busy={busy === p.id}
                        label={`${p.enabled ? "Disable" : "Enable"} ${p.name}`}
                        onChange={() => void toggle(p)}
                      />
                      <button
                        type="button"
                        className="plugin-more"
                        aria-label={`More actions for ${p.name}`}
                        aria-haspopup="menu"
                        onClick={(e) => {
                          e.stopPropagation();
                          setMenu({ plugin: p, x: e.clientX, y: e.clientY });
                        }}
                      >
                        ⋯
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))
      )}
      <p className="st-hint">
        Changes apply immediately in the open windows, so you can toggle or
        remove several plugins before resetting. Fully unloading a Rust backend
        needs an app restart. Imported plugins are copied into the app data
        directory.
      </p>

      {/* Portaled: the card's backdrop-filter/transform makes it the
          containing block for fixed descendants, so an in-tree menu would be
          positioned relative to the card and clipped by the scroll area. */}
      {menu &&
        createPortal(
          <ContextMenu
            x={menu.x}
            y={menu.y}
            onClose={() => setMenu(null)}
            items={[
              {
                label: `Delete ${menu.plugin.name}`,
                danger: true,
                action: () => {
                  setPendingDelete(menu.plugin);
                  setMenu(null);
                },
              },
            ]}
          />,
          document.body,
        )}

      {pendingDelete && (
        <ConfirmModal
          title="Delete plugin?"
          message={
            pendingDelete.bundled
              ? `Remove "${pendingDelete.name}"? Its data is kept and it can be reinstalled with "Restore bundled features".`
              : `Delete "${pendingDelete.name}"? This removes the plugin from disk and cannot be undone.`
          }
          busy={deleting !== null}
          onClose={() => deleting === null && setPendingDelete(null)}
          onConfirm={() => void confirmDelete()}
        />
      )}
    </SectionCard>
  );
}
