import { getCurrentWindow } from "@tauri-apps/api/window";
import { avatarBus } from "../avatar-bus";

// Drag-react: the 3D character reacts while its window is carried. The OS
// keeps doing the actual drag (native startDragging stays smooth); during it
// the webview still receives `tauri://move` events (App.tsx already relies on
// that for position persistence), so drag state and velocity are derived from
// those events. This module measures and owns the drag lifecycle; the vrm
// engine does all the animation — it smooths the lean per frame, shifts the
// model root opposite the motion, and settles back on release. No CSS, no rAF
// loop here.
//
// Why the lifecycle is timer + pointer based (and NOT the startDragging
// promise): Tauri v2's `start_dragging` command only posts a DragWindow message
// to the event loop and returns immediately — the blocking OS drag happens
// later in that message handler — so the JS promise resolves near mouse-DOWN,
// not mouse-up. Awaiting it to close the session closes it before any move.
// On macOS the native drag loop also swallows pointerup, so release is
// detected by a short idle settle plus a longer activity backstop; pointerup /
// pointercancel close promptly on platforms where they do survive.
//
// The short settle timer only decays the lean and re-baselines position; it
// does NOT permanently disarm. Move events that resume while the button is
// still held re-feed automatically (the first event after a settle only
// re-baselines, so a one-shot programmatic move — snap/restore/setSize — never
// produces a velocity spike). The latch fully closes on pointer release, the
// activity backstop, or dispose; while closed, programmatic moves are ignored.

/** No move events for this long while pressed → the motion paused: decay the
 *  lean to zero and re-baseline. Short, but does not close the drag latch. */
export const DRAG_IDLE_MS = 130;

/** Hard backstop: close the drag latch this long after the last activity
 *  (pointerdown or move). Covers macOS where pointerup is swallowed and the
 *  drag promise is useless. Generous enough that press-and-hold before the
 *  first move and normal mid-drag pauses keep reacting (the old 250ms arm /
 *  130ms idle permanent disarm is what made the reaction intermittent). */
export const ACTIVITY_CLOSE_MS = 2000;

/** Normalized lean per logical px/ms of drag velocity (a brisk drag runs
 *  ~2-4 px/ms, so ~2.2 saturates the lean). */
const LEAN_PER_SPEED = 0.45;

const clamp = (v: number, max: number) => Math.max(-max, Math.min(max, v)) || 0;

/** Velocity → normalized carry lean. +x = dragging right, +y = dragging
 *  down (screen axes). The engine maps these to the opposite-of-motion lag.
 *  `|| 0` normalizes -0 (multiplier of -0 velocity) so it never compares
 *  unequal to zero downstream. Pure so tests can pin the mapping. */
export function leanFromVelocity(vx: number, vy: number): { x: number; y: number } {
  return {
    x: clamp(vx * LEAN_PER_SPEED, 1),
    y: clamp(vy * LEAN_PER_SPEED, 1),
  };
}

export type DragReactOptions = {
  /** The full-window interaction canvas — grabs (drags) start here. */
  canvas: () => HTMLCanvasElement | null;
  /** Live switch (Settings > General > Window Behavior); consulted per
   *  event, so toggling needs no re-init. Omit = always on. */
  enabled?: () => boolean;
};

// ─── Injectable session state machine ───
// The DOM/Tauri wiring at the bottom supplies the clock, timers, native drag
// start, and event feed. Keeping them injected lets the flaky timing
// scenarios (long press before the first move, mid-drag pause + resume,
// programmatic moves) be unit-tested without a DOM or a live window.

export type CarryLean = { x: number; y: number } | null;

export type DragSessionDeps = {
  /** Feed a normalized lean; null = settle/reset the pose. */
  setCarry: (lean: CarryLean) => void;
  /** Begin the native window drag (fire-and-forget; do NOT await for end). */
  startNativeDrag: () => Promise<void> | void;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
  /** Live fx gate; omit = always enabled. */
  isEnabled?: () => boolean;
  /** Reduced-motion gate; when true the reaction never arms (the native drag
   *  still runs). Omit = motion allowed. */
  reducedMotion?: () => boolean;
};

export type DragSession = {
  /** Canvas pointer press (button number). Left only: right-click is the
   *  context menu and must not start a drag. */
  pointerDown: (button: number) => void;
  /** A `tauri://move` payload in physical px plus the monitor scale factor. */
  windowMoved: (payload: { x: number; y: number }, dpr: number) => void;
  /** Pointer release fast-path (pointerup): terminal close. */
  release: () => void;
  /**
   * The OS/WM took over the pointer for the native window drag — Linux/X11
   * WebKitGTK fires `pointercancel` at drag start. Non-terminal: the latch
   * stays open so move events keep feeding the sway.
   */
  gestureHandoff: () => void;
  /** Tear down (engine/window unmount): settle and invalidate. */
  dispose: () => void;
};

export function createDragSession(deps: DragSessionDeps): DragSession {
  // Latch: a physical press/drag may be live. Move events are only fed while
  // latched, which is what ignores programmatic window moves. The short
  // settle decay does NOT clear this; only release / activity timeout /
  // dispose do.
  let latched = false;
  let lastPos: { x: number; y: number } | null = null;
  let lastMoveAt = 0;
  let settleTimer = 0;
  let activityTimer = 0;

  const clearSettle = () => {
    if (settleTimer) {
      deps.clearTimer(settleTimer);
      settleTimer = 0;
    }
  };

  const clearActivity = () => {
    if (activityTimer) {
      deps.clearTimer(activityTimer);
      activityTimer = 0;
    }
  };

  /** (Re)arm the hard backstop. Reset on every press and every move so a
   *  live drag never times out, while a released/swallowed drag closes. */
  const armActivity = () => {
    clearActivity();
    activityTimer = deps.setTimer(hardClose, ACTIVITY_CLOSE_MS);
  };

  /** Motion paused: decay the lean, but keep the latch. Re-baseline position
   *  so movement resuming after the pause — or a one-shot programmatic move
   *  such as snap/restore/setSize — doesn't inherit the pre-pause gap as one
   *  huge velocity. The first post-settle event only re-baselines. */
  const settleLean = () => {
    settleTimer = 0;
    lastPos = null;
    deps.setCarry(null);
  };

  /** Full close: release detected (pointerup/cancel), activity backstop, or
   *  teardown. After this, move events are ignored until the next press. */
  const hardClose = () => {
    latched = false;
    lastPos = null;
    lastMoveAt = 0;
    clearSettle();
    clearActivity();
    deps.setCarry(null);
  };

  const pointerDown = (button: number) => {
    if (button !== 0) return; // right-click opens the context menu, not a drag

    // The OS does the actual window move. Start it for every left press, even
    // when the sway fx is disabled, so dragging the window never depends on
    // the pref. Fire-and-forget: the promise resolves at drag START (the
    // command only queues the OS drag), so it must not gate the session.
    try {
      void Promise.resolve(deps.startNativeDrag()).catch(() => {});
    } catch {
      /* no Tauri runtime: pointer/move state still works where events exist */
    }

    if (deps.isEnabled && !deps.isEnabled()) return;
    if (deps.reducedMotion && deps.reducedMotion()) return;

    // (Re)open the latch. A duplicate pointerdown while one is live just
    // resets the baseline and timers.
    clearSettle();
    clearActivity();
    latched = true;
    lastPos = null;
    lastMoveAt = 0;
    armActivity(); // click with no move + swallowed pointerup still closes
  };

  const windowMoved = (payload: { x: number; y: number }, dpr: number) => {
    // Programmatic moves (snap presets, restore, size re-apply) arrive with no
    // latched press — never sway for those.
    if (!latched) return;
    if (deps.isEnabled && !deps.isEnabled()) {
      hardClose(); // toggled off mid-drag
      return;
    }

    const now = deps.now();
    const scale = dpr || 1;
    const pos = { x: payload.x / scale, y: payload.y / scale };

    if (lastPos) {
      const dx = pos.x - lastPos.x;
      const dy = pos.y - lastPos.y;
      if (dx !== 0 || dy !== 0) {
        const dt = now - lastMoveAt;
        // Clamp so a long hold before the first jerk doesn't dilute the
        // velocity, and a pause gap doesn't inflate it (lastPos is reset on
        // settle, but bound dt regardless).
        const vdt = Math.min(Math.max(dt, 1), 100);
        deps.setCarry(leanFromVelocity(dx / vdt, dy / vdt));
      }
    }
    lastPos = pos;
    lastMoveAt = now;

    // Motion-pause settle (decay only) + keep the hard backstop alive while
    // events stream. Resume after settle re-feeds; continuous drag resets
    // both timers every event.
    clearSettle();
    settleTimer = deps.setTimer(settleLean, DRAG_IDLE_MS);
    armActivity();
  };

  const release = () => {
    if (latched) hardClose();
  };

  // pointercancel at native-drag handoff (Linux/X11 WebKitGTK): the WM's move
  // grab consumed the pointer, which is the drag START, not a release. Closing
  // the latch here would drop every following tauri://move (the window drags
  // but the avatar never sways). Keep the latch; the idle settle + activity
  // backstop still decay/close if moves or the real release never arrive.
  const gestureHandoff = () => {
    if (!latched) return;
    armActivity();
  };

  const dispose = () => {
    hardClose();
  };

  return { pointerDown, windowMoved, release, gestureHandoff, dispose };
}

export function initDragReact({ canvas, enabled }: DragReactOptions): () => void {
  const canvasEl = canvas();
  if (!canvasEl) return () => {}; // nothing to arm from — inert

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  let unlistenMoved: (() => void) | null = null;

  const session = createDragSession({
    setCarry: (lean) => avatarBus().setCarry(lean),
    startNativeDrag: () => getCurrentWindow().startDragging(),
    now: () => performance.now(),
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (id) => window.clearTimeout(id),
    isEnabled: enabled,
    reducedMotion: () => reducedMotion.matches,
  });

  const onPointerDown = (e: PointerEvent) => session.pointerDown(e.button);
  // Real release closes promptly on platforms where the native drag loop lets
  // pointer events through; the activity backstop covers macOS where pointerup
  // is swallowed. No blur disarm: the drag loop can transiently shift focus, and
  // a blur handler used to kill a live drag mid-flight with no way to re-arm.
  const onPointerUp = () => session.release();
  // Linux/X11 WebKitGTK dispatches pointercancel when the WM takes the pointer
  // for the _NET_WM_MOVERESIZE drag (startDragging -> begin_move_drag). That is
  // the OS handoff, not a release: keep the latch armed so tauri://move events
  // keep feeding the sway.
  const onPointerCancel = () => session.gestureHandoff();

  canvasEl.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerCancel);

  try {
    void getCurrentWindow()
      .onMoved((e) => session.windowMoved(e.payload, window.devicePixelRatio || 1))
      .then((u) => {
        unlistenMoved = u;
      })
      .catch(() => {
        // Listen registration rejected (no runtime / permission): the pointer
        // fast paths remain, there are just no window-move events.
      });
  } catch {
    // Synchronous throw (plain browser dev tab): same fallback.
  }

  return () => {
    session.dispose();
    unlistenMoved?.();
    canvasEl.removeEventListener("pointerdown", onPointerDown);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerCancel);
  };
}
