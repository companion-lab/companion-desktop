import { describe, expect, it, vi } from "vitest";
import {
  ACTIVITY_CLOSE_MS,
  createDragSession,
  leanFromVelocity,
  type CarryLean,
  type DragSession,
} from "./drag-react";

describe("leanFromVelocity", () => {
  it("maps rightward motion to a positive lean.x and trails vertically at zero", () => {
    const l = leanFromVelocity(2, 0);
    expect(l.x).toBeGreaterThan(0);
    expect(l.y).toBe(0);
  });

  it("maps downward motion to a positive lean.y", () => {
    const l = leanFromVelocity(0, 3);
    expect(l.y).toBeGreaterThan(0);
    expect(l.x).toBe(0);
  });

  it("saturates brisk drags at ±1 per axis", () => {
    const l = leanFromVelocity(100, -100);
    expect(l.x).toBeLessThanOrEqual(1);
    expect(l.y).toBeGreaterThanOrEqual(-1);
  });

  it("is point-symmetric: reversed motion mirrors the lean", () => {
    const a = leanFromVelocity(1, -1);
    const b = leanFromVelocity(-1, 1);
    expect(b.x).toBeCloseTo(-a.x, 10);
    expect(b.y).toBeCloseTo(-a.y, 10);
  });

  it("is quiet at rest", () => {
    expect(leanFromVelocity(0, 0)).toEqual({ x: 0, y: 0 });
  });
});

// ─── Session controller harness ───
// Injects a controllable clock, manual timers, and spies — no DOM, no Tauri.

type Harness = {
  session: DragSession;
  startNativeDrag: ReturnType<typeof vi.fn>;
  carries: CarryLean[];
  press: (button?: number) => void;
  move: (x: number, y: number) => void;
  advance: (ms: number) => void;
  release: () => void;
  handoff: () => void;
  lastCarry: () => CarryLean;
  nonNull: () => CarryLean[];
};

function makeHarness(opts: { enabled?: boolean; reduced?: boolean } = {}): Harness {
  const carries: CarryLean[] = [];
  let now = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; due: number }>();

  let enabled = opts.enabled ?? true;

  const startNativeDrag = vi.fn(() => Promise.resolve());
  const setCarry = vi.fn((lean: CarryLean) => {
    carries.push(lean);
  });

  const session = createDragSession({
    setCarry,
    startNativeDrag,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, due: now + ms });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    isEnabled: () => enabled,
    reducedMotion: opts.reduced ? () => true : undefined,
  });

  const advance = (ms: number) => {
    const target = now + ms;
    // Fire due timers in due-time order. Settle/activity callbacks don't
    // schedule new timers, but rescan so anything due within range runs.
    for (;;) {
      let next: { id: number; due: number; fn: () => void } | null = null;
      for (const [id, t] of timers) {
        if (t.due <= target && (!next || t.due < next.due)) {
          next = { id, due: t.due, fn: t.fn };
        }
      }
      if (!next) break;
      now = next.due;
      timers.delete(next.id);
      next.fn();
    }
    now = target;
  };

  return {
    session,
    startNativeDrag,
    carries,
    press: (button = 0) => session.pointerDown(button),
    move: (x, y) => session.windowMoved({ x, y }, 1),
    advance,
    release: () => session.release(),
    handoff: () => session.gestureHandoff(),
    lastCarry: () => carries[carries.length - 1],
    nonNull: () => carries.filter((c): c is Exclude<CarryLean, null> => c !== null),
  };
}

/** A realistic drag burst: first event re-baselines, second feeds velocity. */
function dragRight(h: Harness, from: number, to: number) {
  h.move(from, 0);
  h.advance(16);
  h.move(to, 0);
}

describe("drag session lifecycle", () => {
  it("reacts to the first move after a long press-and-hold (no short arm timeout)", () => {
    const h = makeHarness();
    h.press();
    expect(h.startNativeDrag).toHaveBeenCalledTimes(1);

    // Held still for a full second before moving — the old 250ms arm timer
    // used to fully disarm here, dropping every later move event.
    h.advance(1000);
    dragRight(h, 0, 40);

    const lean = h.lastCarry();
    expect(lean).not.toBeNull();
    expect(lean?.x).toBeGreaterThan(0);
  });

  it("keeps reacting after a mid-drag pause longer than the settle idle", () => {
    const h = makeHarness();
    h.press();
    dragRight(h, 0, 40);
    expect(h.lastCarry()?.x).toBeGreaterThan(0);

    // Pause while still holding: settle (130ms) decays the lean to zero, but
    // the latch stays open (activity backstop is 2s). The old idle timer
    // permanently disarmed, so resume was ignored.
    h.advance(300);
    expect(h.lastCarry()).toBeNull();

    // Resume: first event re-baselines, the next feeds velocity again.
    h.move(80, 0);
    h.advance(16);
    h.move(120, 0);
    expect(h.lastCarry()?.x).toBeGreaterThan(0);
  });

  it("does not feed a one-shot programmatic move after settle (re-baseline)", () => {
    const h = makeHarness();
    h.press();
    dragRight(h, 0, 40);
    const fedDuringDrag = h.nonNull().length;

    // Pause → settle. Latch is still open here (activity timeout not reached),
    // simulating the post-drag window where the app re-applies size / snaps.
    h.advance(300);
    expect(h.lastCarry()).toBeNull();

    // A single instantaneous setPosition (snap/restore/reapply) is one event;
    // the post-settle re-baseline means it must NOT produce a lean.
    h.move(500, 0);
    expect(h.nonNull()).toHaveLength(fedDuringDrag);
  });

  it("ignores moves with no press, and after pointer release", () => {
    const h = makeHarness();

    // Snap/restore/setPosition fire onMoved with no latched press.
    h.move(100, 0);
    expect(h.nonNull()).toHaveLength(0);

    h.press();
    dragRight(h, 0, 40);
    expect(h.nonNull().length).toBeGreaterThan(0);

    h.release(); // pointerup / pointercancel
    expect(h.lastCarry()).toBeNull();

    // Further moves (programmatic, or a swallowed-release drag tail) are out.
    h.move(200, 0);
    h.advance(16);
    h.move(240, 0);
    const afterRelease = h.nonNull().length;
    h.move(300, 0);
    expect(h.nonNull()).toHaveLength(afterRelease);
  });

  it("keeps reacting when the OS grab fires pointercancel at drag start (Linux/X11 handoff)", () => {
    const h = makeHarness();
    h.press();
    expect(h.startNativeDrag).toHaveBeenCalledTimes(1);

    // WebKitGTK fires pointercancel when begin_move_drag / _NET_WM_MOVERESIZE
    // lets the WM take the pointer. That is the native-drag handoff, not a
    // release: the latch must stay open so later tauri://move events feed.
    h.handoff();

    dragRight(h, 0, 40);
    expect(h.lastCarry()).not.toBeNull();
    expect(h.lastCarry()?.x).toBeGreaterThan(0);

    // The genuine pointerup release still closes and ignores later moves.
    h.release();
    expect(h.lastCarry()).toBeNull();
    const afterRelease = h.nonNull().length;
    h.move(80, 0);
    h.advance(16);
    h.move(120, 0);
    expect(h.nonNull()).toHaveLength(afterRelease);
  });

  it("hard-closes the latch on the activity backstop when pointerup is swallowed", () => {
    const h = makeHarness();
    h.press();
    dragRight(h, 0, 40);
    expect(h.nonNull().length).toBeGreaterThan(0);

    // No pointerup (macOS native drag swallows it): well past the 2s backstop
    // with no events, the latch closes and settles.
    h.advance(ACTIVITY_CLOSE_MS + 500);
    expect(h.lastCarry()).toBeNull();

    const count = h.nonNull().length;
    h.move(900, 0);
    h.advance(16);
    h.move(940, 0);
    expect(h.nonNull()).toHaveLength(count);
  });

  it("still starts the native drag when the fx pref is disabled, but never feeds", () => {
    const h = makeHarness({ enabled: false });
    h.press();
    // Window dragging is independent of the sway effect.
    expect(h.startNativeDrag).toHaveBeenCalledTimes(1);

    dragRight(h, 0, 40);
    expect(h.nonNull()).toHaveLength(0);
  });

  it("does not start a drag or session for a right-click", () => {
    const h = makeHarness();
    h.press(2); // button 2 = right
    expect(h.startNativeDrag).not.toHaveBeenCalled();
    h.move(0, 0);
    expect(h.nonNull()).toHaveLength(0);
  });

  it("starts the native drag but suppresses the reaction under reduced motion", () => {
    const h = makeHarness({ reduced: true });
    h.press();
    expect(h.startNativeDrag).toHaveBeenCalledTimes(1);

    dragRight(h, 0, 40);
    expect(h.nonNull()).toHaveLength(0);
  });

  it("settles and stops feeding when disposed mid-drag", () => {
    const h = makeHarness();
    h.press();
    dragRight(h, 0, 40);
    const fedBefore = h.nonNull().length;
    expect(fedBefore).toBeGreaterThan(0);

    h.session.dispose();
    expect(h.lastCarry()).toBeNull();

    h.move(80, 0);
    h.advance(16);
    h.move(120, 0);
    expect(h.nonNull()).toHaveLength(fedBefore);
  });
});
