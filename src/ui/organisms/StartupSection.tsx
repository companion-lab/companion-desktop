// Launch-at-login section: reads and toggles the OS-managed login item through
// the autostart_* commands (Rust wraps tauri-plugin-autostart). The OS is the
// source of truth — the login item can be changed externally via System
// Settings / Task Manager — so state is read on mount and reconciled after each
// toggle rather than cached in localStorage. Desktop only: builtin.tsx does not
// register this section in browser/web-bridge mode, where an OS login item is
// meaningless and the commands have no bridge implementation.

import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { SectionCard } from "../molecules/SectionCard";

export function StartupSection() {
  // null = the initial OS read is in flight; the switch stays disabled until
  // we know the real login-item state.
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Read the live login-item state once when the section mounts (the General
  // tab stays alive after first visit, so reopening settings remounts nothing
  // new — but a settings window reopen / app restart always re-runs this).
  useEffect(() => {
    let alive = true;
    invoke<boolean>("autostart_is_enabled")
      .then((v) => {
        if (alive) {
          setEnabled(v);
          setError(null);
        }
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, []);

  const toggle = useCallback(async (next: boolean) => {
    setBusy(true);
    setError(null);
    // Immediate feedback: the controlled switch follows the click before the
    // OS write round-trips. Reconciled against the real state below.
    setEnabled(next);
    try {
      await invoke(next ? "autostart_enable" : "autostart_disable");
      // Confirm against the OS rather than trusting the write: policy or an
      // external override can leave the login item in another state.
      setEnabled(await invoke<boolean>("autostart_is_enabled"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // Revert the optimistic switch to the actual OS state without clearing
      // the write error; if this read also fails, keep the optimistic value.
      try {
        setEnabled(await invoke<boolean>("autostart_is_enabled"));
      } catch {
        /* the write error is already shown; a failed read adds nothing */
      }
    } finally {
      setBusy(false);
    }
  }, []);

  return (
    <SectionCard title="Startup">
      {error && (
        <p className="st-hint" style={{ color: "#e5484d" }} role="alert">
          {error}
        </p>
      )}
      <label className="st-window-toggle">
        <input
          type="checkbox"
          checked={enabled ?? false}
          disabled={busy || enabled === null}
          onChange={(e) => void toggle(e.target.checked)}
        />
        <span className="st-window-toggle-text">
          <span className="st-window-toggle-label">
            Run on system startup {busy ? "(applying…)" : ""}
          </span>
          <span className="st-field-hint">
            Automatically open Companion when you log in to this computer. You
            can also change this in the system login and startup settings.
          </span>
        </span>
      </label>
    </SectionCard>
  );
}
