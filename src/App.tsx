import { useCallback, useEffect, useRef, useState } from "react";
import { initClickThrough } from "./ui/click-through";
import { avatarBus } from "./avatar-bus";
import { invoke } from "@tauri-apps/api/core";
import { applyWindowSize } from "./window-size";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { onUiPrefsChanged, onWindowPrefsChanged, type UiPrefs, type WindowPrefs } from "./events";
import { loadUiPrefs } from "./ui-prefs";
import { loadWindowPrefs, DEFAULT_WINDOW_PREFS } from "./window-prefs";
import {
  applyWindowBehavior,
  armPositionTracking,
  clickThroughEnabled,
  persistCurrentPosition,
  restoreWindowLayout,
  snapToAnchor,
} from "./window-control";
import { MainWindowLayout } from "./ui/templates/MainWindowLayout";
import { AvatarWindowLayout } from "./ui/templates/AvatarWindowLayout";
import { isPrimaryAvatarWindow } from "./avatar-windows";
import { initDragReact } from "./ui/drag-react";
import { initMobileKeyboardGuard } from "./ui/mobile-keyboard";
import { SlotOutlet, WidgetHost } from "./plugins/slots";
import { isWebBridge } from "./web/bridge";
import {
  pauseFollowingForDrag,
  reportSeatAnchor,
  resumeFollowingAfterDrag,
  sittingStatus,
  stickToWindowAtDrop,
  type SittingEvent,
} from "./window-sitting";

const WINDOW_SIZE_STORE = "companion:window-size";

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Native Tauri avatar windows use the avatar-only layout; the web bridge /
  // plain browser keeps the full companion layout.
  const nativeAvatar =
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    !isWebBridge();

  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(loadUiPrefs);
  // Live window prefs for the click-through gate; also the diff base for
  // applying preference changes arriving from the settings window. The
  // startup effect below assigns the loaded value before the click-through
  // effect (declaration order) starts polling.
  const winPrefsRef = useRef<WindowPrefs | null>(null);
  // True while the companion is perched on another app's window: the native
  // follower owns our position, so move-driven size re-apply / position
  // persistence must stand down.
  const sittingRef = useRef(false);
  // True for the lowest-numbered avatar window. Only the primary restores /
  // saves the saved layout and participates in window sitting; additional VRM
  // windows stay at their cascade position and drag freely.
  const primaryRef = useRef(!nativeAvatar);

  useEffect(() => {
    const applySaved = () => {
      try {
        const raw = localStorage.getItem(WINDOW_SIZE_STORE);
        if (!raw) return;
        const { width, height } = JSON.parse(raw);
        if (typeof width === "number" && typeof height === "number") {
          void applyWindowSize({ width, height });
        }
      } catch {
        /* ignore */
      }
    };
    applySaved();

    // Window layout prefs (position restore, always-on-top, follow-Spaces)
    // + arm debounced position saving once the restore is done, so the OS's
    // pre-restore placement can't overwrite the stored position.
    const winPrefs = loadWindowPrefs();
    winPrefsRef.current = winPrefs;
    void applyWindowBehavior(winPrefs);
    let disposed = false;
    // Only the primary (lowest-numbered) avatar window restores/saves the
    // shared layout; additional VRM windows keep their Rust cascade position
    // and must not overwrite the primary's saved position.
    const resolvePrimary: Promise<boolean> = nativeAvatar
      ? isPrimaryAvatarWindow()
      : Promise.resolve(true);
    void resolvePrimary.then((isPrimary) => {
      if (disposed) return;
      primaryRef.current = isPrimary;
      if (!isPrimary) return;
      void restoreWindowLayout(winPrefs).finally(() => {
        if (!disposed) armPositionTracking();
      });
    });

    // Moving the window between monitors (especially across different DPIs)
    // can make the OS/Tauri resize it. Re-apply the user's chosen size so it
    // doesn't silently change.
    let timer: number | null = null;
    const scheduleReapply = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        applySaved();
      }, 150);
    };
    // Persist the position after a drag settles (saved physical px, restored
    // on the next launch).
    let posTimer: number | null = null;
    const scheduleSavePosition = () => {
      if (posTimer !== null) window.clearTimeout(posTimer);
      posTimer = window.setTimeout(() => {
        posTimer = null;
        void persistCurrentPosition();
      }, 500);
    };

    // Window sitting (see ./window-sitting.ts): dropping the avatar on another
    // app's window makes it stick there and follow it. A drag is a left press
    // on the interaction canvas; its end is pointerup where available, or an
    // idle gap in the move events on macOS (the native drag loop swallows
    // pointerup), so both schedule the same finish.
    let dragActive = false;
    let dragMoved = false;
    let pausedForDrag = false;
    let dragEndTimer: number | null = null;
    const finishDrag = () => {
      if (dragEndTimer !== null) {
        window.clearTimeout(dragEndTimer);
        dragEndTimer = null;
      }
      if (!dragActive) return;
      const moved = dragMoved;
      const wasPaused = pausedForDrag;
      dragActive = false;
      dragMoved = false;
      pausedForDrag = false;
      // Window sitting belongs to the primary avatar only; secondary VRM
      // windows just drag freely.
      if (!primaryRef.current) return;
      if (!moved) {
        // A plain click: if following was paused, resume it unchanged.
        if (wasPaused) void resumeFollowingAfterDrag().catch(() => {});
        return;
      }
      // Stick to the window under the avatar (or release if none). The seat
      // anchor aligns the pelvis for a true seated pose; the lowest opaque
      // row remains as the feet-perch fallback.
      const seat = avatarBus().seatAnchor?.() ?? null;
      const feetY = avatarBus().lowestOpaqueY?.() ?? null;
      void stickToWindowAtDrop({
        seatX: seat?.x ?? null,
        seatY: seat?.y ?? null,
        feetY,
      }).catch(() => {});
    };
    const scheduleDragEnd = (ms: number) => {
      if (dragEndTimer !== null) window.clearTimeout(dragEndTimer);
      dragEndTimer = window.setTimeout(finishDrag, ms);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || dragActive) return;
      dragActive = true;
      dragMoved = false;
      if (sittingRef.current) {
        pausedForDrag = true;
        void pauseFollowingForDrag().catch(() => {});
      }
    };
    const onPointerEnd = () => {
      if (!dragActive) return;
      if (!dragMoved) {
        finishDrag();
        return;
      }
      // Give the final move event a beat to land before measuring the drop.
      scheduleDragEnd(60);
    };
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    const canvas = canvasRef.current;
    canvas?.addEventListener("pointerdown", onPointerDown);

    // Initial sitting state (an attach may already be live from a previous
    // settings action) and live updates from the Rust tracker. Window sitting
    // is bound to the primary avatar window; secondary VRM windows skip it.
    let unlistenSitting: (() => void) | null = null;
    const win = getCurrentWindow();
    void resolvePrimary
      .then((primary) => {
        if (disposed || !primary) return null;
        void sittingStatus()
          .then((status) => {
            if (disposed) return;
            sittingRef.current = status.attached;
            avatarBus().setSitting?.(
              status.attached && status.mode !== "feet",
            );
          })
          .catch(() => {});
        return win.listen<SittingEvent>("window-sitting-changed", (event) => {
          const was = sittingRef.current;
          const status = event.payload.status;
          sittingRef.current = status.attached;
          avatarBus().setSitting?.(
            status.attached && status.mode !== "feet",
          );
          if (!was && sittingRef.current) {
            // Perched: drop pending layout writes so they cannot record the
            // follower's moves.
            if (timer !== null) {
              window.clearTimeout(timer);
              timer = null;
            }
            if (posTimer !== null) {
              window.clearTimeout(posTimer);
              posTimer = null;
            }
          } else if (was && !sittingRef.current) {
            // Released or target closed: normal move handling returns, and the
            // follow-Spaces pref (disabled while sitting so the avatar stays on
            // the target window's Space) is re-applied from the user's saved
            // window prefs.
            scheduleReapply();
            void persistCurrentPosition();
            void applyWindowBehavior(loadWindowPrefs()).catch(() => {});
          }
        });
      })
      .then((unlisten) => {
        if (!unlisten) return;
        if (disposed) unlisten();
        else unlistenSitting = unlisten;
      })
      .catch(() => {});

    let unlistenMoved: (() => void) | null = null;
    let unlistenScale: (() => void) | null = null;
    void win.onMoved(() => {
      if (dragActive) {
        dragMoved = true;
        // macOS swallows pointerup during the native drag loop: treat an idle
        // gap in move events as the end of the drag.
        scheduleDragEnd(350);
        // While perched the follower is paused and the drag owns the
        // position; do not record it as a resting layout.
        if (sittingRef.current) return;
      }
      if (sittingRef.current) return;
      scheduleReapply();
      if (primaryRef.current) scheduleSavePosition();
    }).then((u) => { unlistenMoved = u; });
    void win.onScaleChanged(scheduleReapply).then((u) => { unlistenScale = u; });
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      if (posTimer !== null) window.clearTimeout(posTimer);
      if (dragEndTimer !== null) window.clearTimeout(dragEndTimer);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      canvas?.removeEventListener("pointerdown", onPointerDown);
      unlistenSitting?.();
      unlistenMoved?.();
      unlistenScale?.();
    };
  }, []);

  // Report the renderer's projected pelvis anchor to Rust so Settings →
  // Attach (which has no drag contact point) can center and seat the avatar.
  // This is only a bone projection; the expensive alpha readback stays on
  // drag end.
  useEffect(() => {
    if (!nativeAvatar) return;
    let lastKey = "";
    const report = () => {
      if (!primaryRef.current) return;
      const anchor = avatarBus().seatAnchor?.() ?? null;
      if (!anchor) return;
      const height = window.innerHeight;
      const key = `${Math.round(anchor.x)}:${Math.round(anchor.y)}:${height}`;
      if (key === lastKey) return;
      lastKey = key;
      void reportSeatAnchor({ x: anchor.x, y: anchor.y, height }).catch(() => {});
    };
    report();
    const timer = window.setInterval(report, 1000);
    window.addEventListener("resize", report);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("resize", report);
    };
  }, [nativeAvatar]);

  useEffect(() => {
    const offUi = onUiPrefsChanged((p) => {
      setUiPrefs(p);
    });
    return () => {
      offUi();
    };
  }, []);

  // Keep the primary-avatar role live: closing avatar-1 promotes avatar-2,
  // which then takes over position restore and window sitting.
  useEffect(() => {
    if (!nativeAvatar) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    const win = getCurrentWindow();
    void win
      .listen("avatar-windows-changed", () => {
        void isPrimaryAvatarWindow().then((isPrimary) => {
          if (disposed) return;
          primaryRef.current = isPrimary;
        });
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [nativeAvatar]);

  // Window prefs changed (settings window or a prefs write here): apply the
  // diff, not everything — e.g. a position save must not re-snap the window.
  useEffect(() => {
    return onWindowPrefsChanged((p) => {
      const prev = winPrefsRef.current ?? DEFAULT_WINDOW_PREFS;
      winPrefsRef.current = p;
      if (p.alwaysOnTop !== prev.alwaysOnTop || p.followSpaces !== prev.followSpaces) {
        void applyWindowBehavior(p);
      }
      if (p.anchor !== prev.anchor && p.anchor !== "free" && primaryRef.current) {
        void snapToAnchor(p.anchor);
      }
      // clickThrough is read live by the click-through poll via winPrefsRef.
    });
  }, []);

  // Click-through polls the cursor and reads pixel alpha through the avatar
  // bus (the avatar engine provider answers; no-ops until one is installed).
  // Controlled by the General-tab pref (live) plus the plugin runtime
  // override (ctx.window.setClickThrough); the poll reads both live.
  // Skipped for web clients: the poll reads the HOST machine's cursor and
  // every window mutation is a bridge no-op, so it would be ~11 pure
  // WebSocket round trips/second on the page's own bridge connection.
  useEffect(() => {
    if (isWebBridge()) return;
    return initClickThrough({
      canvas: () => canvasRef.current,
      alphaAt: (x, y) => avatarBus().pixelAlphaAt(x, y),
      enabled: () =>
        clickThroughEnabled(winPrefsRef.current ?? DEFAULT_WINDOW_PREFS),
    });
  }, []);

  // Drag-react (see ./ui/drag-react.ts): the character sways while its window
  // is dragged and settles on release. Gated on the same General-tab pref
  // pattern as click-through (read live via winPrefsRef). Skipped for web
  // clients like the click-through poll: a browser tab has no desktop window
  // to drag, so onMoved would never fire anyway.
  useEffect(() => {
    if (isWebBridge()) return;
    return initDragReact({
      canvas: () => canvasRef.current,
      enabled: () => winPrefsRef.current?.interactionFx ?? true,
    });
  }, []);

  // Mobile keyboard guard (see ./ui/mobile-keyboard.ts): keeps the fixed
  // avatar canvases pinned and the window unpanned while the on-screen
  // keyboard is open. Persistent no-op on desktop. Not gated on isWebBridge:
  // the web client on a phone is exactly where the keyboard moves things.
  useEffect(() => initMobileKeyboardGuard(), []);

  const onContextMenuAction = useCallback((action: string) => {
    if (action === "settings") {
      // Browser pages have no desktop window to reveal — the settings page
      // is its own route. The web bridge serves it at /app/settings (and
      // injects the access token there); the plain Vite dev server only has
      // the multi-page entry, /settings.html (it would otherwise answer
      // /app/settings with the main window).
      if (isWebBridge()) {
        window.location.href = "/app/settings";
        return;
      }
      if (!("__TAURI_INTERNALS__" in window)) {
        window.location.href = "/settings.html";
        return;
      }
      invoke("open_settings").catch(console.error);
    } else if (action === "inspect") {
      if (import.meta.env.DEV) {
        invoke("open_devtools").catch((e) => console.error(String(e)));
      }
    }
  }, []);

  if (nativeAvatar) {
    return (
      <AvatarWindowLayout
        canvasRef={canvasRef}
        onContextMenuAction={onContextMenuAction}
        hideChat={uiPrefs.hideChat}
      />
    );
  }

  return (
    <MainWindowLayout canvasRef={canvasRef} onContextMenuAction={onContextMenuAction}>
      {/* Plugin widgets: overlay widgets position themselves (fixed/absolute). */}
      <SlotOutlet slot="main.overlay" />
      <SlotOutlet slot="main.top" />
      <div style={uiPrefs.hideChat ? { display: "none" } : undefined}>
        {/* The chat plugin overrides this target; the avatar callbacks are
            the only contract it needs — they route through the bus to the
            avatar engine provider. */}
        <WidgetHost
          targetId="chatPanel"
          onEmotion={(e: unknown) => avatarBus().setEmotion(e as string)}
          onMotion={(m: unknown) => avatarBus().triggerMotion(m as string)}
        />
      </div>
      <SlotOutlet slot="main.bottom" />
    </MainWindowLayout>
  );
}
