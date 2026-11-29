// Console capture → Rust log sink (src-tauri/src/logs.rs). Every webview's
// console (main, settings, and any plugin frontend loaded into them) funnels
// through here so the Settings > Logs panel can read the whole app's output
// in one place — console lines are otherwise per-webview and, in release
// builds, invisible without devtools.
//
// Install it right after the web bridge (invoke needs the bridge installed on
// web pages) and before the plugin host (so plugin logs are captured too).

import { invoke } from "@tauri-apps/api/core";
import { isWebBridge } from "./web/bridge";

type Level = "info" | "warn" | "error";

// Longest formatted message sent to the sink. A single line can carry a
// pretty-printed LLM request body (~tens of KB) or a full request dump; the
// panel scrolls, but the sink (and the event payload) should stay bounded.
const MAX_MSG_CHARS = 32_000;

// Web-bridge pages batch console lines into one invoke per flush window:
// per-line invokes would each be a WebSocket frame the page's main thread
// parses in order, competing with its real traffic (typing, plugin calls).
// Lines regroup by level, so cross-level ordering inside a window is lost —
// fine for a debug glance panel. Desktop webviews keep per-line pushes.
const BATCH_FLUSH_MS = 500;

let installed = false;

// Per-level pending lines (only used when the web bridge is active).
const batchBuffers = new Map<Level, string[]>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;

function flushWebBatch(): void {
  batchTimer = null;
  for (const level of ["info", "warn", "error"] as Level[]) {
    const lines = batchBuffers.get(level);
    if (!lines?.length) continue;
    batchBuffers.delete(level);
    // One frame per level; a burst over the per-message cap splits into
    // chunks instead of one oversized frame.
    let current: string[] = [];
    let size = 0;
    const send = () => {
      if (!current.length) return;
      invoke("log_push", { level, message: current.join("\n") }).catch(() => {});
      current = [];
      size = 0;
    };
    for (const line of lines) {
      if (size + line.length > MAX_MSG_CHARS && current.length) send();
      current.push(line);
      size += line.length;
    }
    send();
  }
}

function queueWebLine(level: Level, message: string): void {
  const lines = batchBuffers.get(level) ?? [];
  lines.push(message);
  batchBuffers.set(level, lines);
  if (batchTimer === null) {
    batchTimer = setTimeout(flushWebBatch, BATCH_FLUSH_MS);
  }
}

/** Idempotent: wraps console.log/info/warn/error once per webview. */
export function installConsoleCapture(): void {
  if (installed) return;
  installed = true;

  // Read once at install: the bridge installs before this module (see the
  // header), so the flag is already set on web pages.
  const batching = isWebBridge();

  const wrap = (
    level: Level,
    orig: (...args: unknown[]) => void,
  ): ((...args: unknown[]) => void) => {
    return (...args: unknown[]) => {
      try {
        const message = formatArgs(args);
        if (message) {
          // Fire-and-forget; on a plain browser dev run (no sink) this just
          // fails silently — the devtools console still has the line.
          if (batching) queueWebLine(level, message);
          else invoke("log_push", { level, message }).catch(() => {});
        }
      } catch {
        /* capture must never break logging */
      }
      orig(...args);
    };
  };

  console.log = wrap("info", console.log.bind(console));
  console.info = wrap("info", console.info.bind(console));
  console.warn = wrap("warn", console.warn.bind(console));
  console.error = wrap("error", console.error.bind(console));
}

function formatArgs(args: unknown[]): string {
  const parts: string[] = [];
  for (const a of args) {
    if (typeof a === "string") {
      parts.push(a);
    } else if (a instanceof Error) {
      // Keep the stack trace — it's what makes an error traceable in the
      // panel. V8 stacks already start with "Name: message", so prefer them.
      parts.push(a.stack ?? `${a.name}: ${a.message}`);
    } else if (typeof a === "object" && a !== null) {
      try {
        parts.push(JSON.stringify(a));
      } catch {
        parts.push(String(a));
      }
    } else {
      parts.push(String(a));
    }
  }
  const joined = parts.join(" ");
  return joined.length > MAX_MSG_CHARS
    ? joined.slice(0, MAX_MSG_CHARS) + `… (+${joined.length - MAX_MSG_CHARS} chars)`
    : joined;
}
