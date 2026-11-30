// Settings UI for the plugin system itself: lists discovered plugins with
// enable/disable, permissions, and load errors; supports importing a plugin
// from a .zip archive and updating one or all plugins to their newest
// release. Dogfoods the same contribution API as everything else
// (registered in builtin.tsx).

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { SectionCard } from "../ui/molecules/SectionCard";
import { Button } from "../ui/atoms/Button";
import { ConfirmModal } from "../ui/molecules/ConfirmModal";
import { disablePlugins, enablePlugin } from "./host";
import type { PluginInfo, PluginUpdateInfo } from "./types";

// Payloads of the update flow's progress/failure events (Rust mirrors in
// plugin_host/update.rs).
type UpdateProgressPayload = {
  pluginId: string;
  received: number;
  total: number | null;
};
type UpdateFailedPayload = { pluginId: string; message: string };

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

export function PluginsSection() {
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PluginInfo | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Enable/disable/delete/restore persist immediately and apply to the open
  // windows right away; the reload (both webviews, clean state) is deferred
  // so several plugins can be changed before one reset.
  const [pendingRestart, setPendingRestart] = useState(false);
  // plugin id → newest version a check found (only when newer than installed).
  const [updates, setUpdates] = useState<Record<string, string>>({});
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
   *  versionCheckUrl. Runs automatically when the section mounts — no button,
   *  and failures stay quiet (console only) so a flaky network never nags. */
  const runUpdateCheck = useCallback(async () => {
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
    }
  }, []);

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
      setUpdates(cache.latest);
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
      if (message) setError(`Updating ${active.pluginId} failed: ${message}`);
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
      } else if (importRef.current) {
        importRef.current = false;
        setImporting(false);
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
    return () => {
      for (const p of [un, unProgress, unFailed]) {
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
        <p className="st-hint">{error ?? "Loading…"}</p>
      </SectionCard>
    );
  }

  // Search filter: match against the plugin's identity, description and
  // permissions, case-insensitively. An empty/whitespace query lists all.
  const q = query.trim().toLowerCase();
  const filtered =
    q === ""
      ? plugins
      : plugins.filter((p) =>
          [p.id, p.name, p.description, ...p.permissions]
            .join(" ")
            .toLowerCase()
            .includes(q),
        );

  // Plugins with an available release right now (drives the Update all
  // button: shown from two updates up, where clicking rows one by one stops
  // being reasonable).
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
        q !== ""
          ? `${filtered.length} / ${plugins.length}`
          : `${plugins.length}`
      }
    >
      {pendingRestart && (
        <div className="st-plugins-pending">
          <span className="st-plugins-pending-text">
            <strong>Plugin changes pending.</strong> Reset now reloads both
            windows and applies everything from a clean state — backends fully
            unload on the next launch.
          </span>
          <Button variant="primary" onClick={() => void resetApp()}>
            Reset now
          </Button>
        </div>
      )}
      {error && <p className="st-hint st-plugins-error">{error}</p>}
      {/* Toolbar: search beside the update-all/import/restore actions. Wraps
          on narrow windows instead of cramming the card head. */}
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
        {updateAllCount > 1 && (
          <Button
            variant="primary"
            disabled={importing || restoring || updatingIds.length > 0}
            onClick={startUpdateAll}
            title={`Install every available plugin update (${updateAllCount} plugins)`}
          >
            {updateAllLabel}
          </Button>
        )}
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
        <Button
          variant="secondary"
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
      ) : filtered.length === 0 ? (
        <p className="st-hint">
          No plugins match <strong>"{query.trim()}"</strong>.
        </p>
      ) : (
        <div className="plugin-list">
          {filtered.map((p) => {
            const updating = updatingIds.includes(p.id);
            return (
              <div
                key={p.id}
                className={`plugin-row${p.enabled ? "" : " plugin-row-disabled"}${updating ? " plugin-row-updating" : ""}`}
              >
                <div className="plugin-info">
                  <div className="plugin-title">
                    <span className="plugin-name">{p.name}</span>
                    <span className="plugin-version">v{p.version}</span>
                    {updates[p.id] && (
                      <span
                        className="st-card-badge plugin-badge-update"
                        title={`Newest release: v${updates[p.id]}`}
                      >
                        update → v{updates[p.id]}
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
                    {p.hasBackend && (
                      <span
                        className={`st-card-badge${p.backendLoaded ? "" : " plugin-badge-warn"}`}
                      >
                        {p.backendLoaded ? "backend loaded" : "backend off"}
                      </span>
                    )}
                  </div>
                  {p.description && (
                    <div className="plugin-desc">{p.description}</div>
                  )}
                  {p.permissions.length > 0 && (
                    <div className="plugin-perms">
                      {p.permissions.map((perm) => (
                        <span key={perm} className="plugin-perm">
                          {perm}
                        </span>
                      ))}
                    </div>
                  )}
                  {p.loadError && (
                    <div className="plugin-error" role="alert">
                      Backend failed to load: {p.loadError}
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
                  <Button
                    variant="secondary"
                    disabled={busy === p.id}
                    aria-label={`${p.enabled ? "Disable" : "Enable"} ${p.name}`}
                    onClick={() => void toggle(p)}
                  >
                    {busy === p.id ? "…" : p.enabled ? "Disable" : "Enable"}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={deleting === p.id}
                    aria-label={`Delete ${p.name}`}
                    onClick={() => setPendingDelete(p)}
                  >
                    {deleting === p.id ? "…" : "Delete"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <p className="st-hint">
        Changes apply immediately in the open windows, so you can toggle or
        remove several plugins before resetting. Fully unloading a Rust backend
        needs an app restart. Imported plugins are copied into the app data
        directory. Plugins whose manifest declares an update URL show an Update
        button when a newer release is available, and Update all installs every
        available release one after another.
      </p>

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
