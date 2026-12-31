//! Window sitting: perch the companion window on another application's
//! window and follow it while it moves or resizes.
//!
//! The primary VRM avatar window already floats always-on-top over everything;
//! this module adds the missing piece: knowing where a *foreign* window is.
//! The user picks a target from a list (see the `vrm` plugin's Window sitting
//! section), and a follower thread repositions the companion so its bottom
//! edge stays on the target's top edge, preserving the horizontal/vertical
//! offsets. Everything stays in Rust because the webview's timers are frozen
//! when it is occluded (see the host-tick comment in `lib.rs`) while the user
//! is off working in the target app.
//!
//! Platform backends live in `macos.rs` / `windows.rs` / `linux.rs` and share
//! one tiny interface:
//! - `supported() -> bool`
//! - `BOUNDS_ARE_LOGICAL: bool` (macOS window bounds are points; Windows and
//!   X11 report physical pixels)
//! - `list_targets() -> Result<Vec<RawTarget>, String>`
//! - `target(id) -> Option<RawTarget>` (also reports minimized/hidden)
//!
//! Coordinate model: the follower works in *logical* companion pixels and
//! always positions with [`LogicalPosition`]. Native target bounds are divided
//! by the companion's scale factor on Windows/X11 (accurate while both windows
//! share a monitor; it re-converts as the companion crosses monitors) and used
//! as-is on macOS, where window bounds already are points.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalPosition, Manager, WebviewWindow};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "linux")]
use linux as platform;
#[cfg(target_os = "macos")]
use macos as platform;
#[cfg(target_os = "windows")]
use windows as platform;

/// Poll interval of the follower thread. 100 ms keeps the avatar glued to a
/// dragged window without noticeable lag and is cheap (one window query).
const FOLLOW_INTERVAL: Duration = Duration::from_millis(100);

/// Host event emitted whenever the sitting state changes. The payload is a
/// [`SittingEvent`]; the frontend uses it to gate position persistence and to
/// refresh the picker UI.
const SITTING_EVENT: &str = "window-sitting-changed";

/// A screen rectangle. Units depend on the producer: native platform units
/// from the backends, logical companion units everywhere in this module.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// One foreign window as reported by a platform backend (native units).
#[derive(Debug, Clone)]
pub struct RawTarget {
    pub id: String,
    pub app_name: String,
    pub title: String,
    pub bounds: Bounds,
    /// The window exists but is minimized/hidden (kept for following so the
    /// avatar can resume where it was when the window comes back).
    pub minimized: bool,
}

/// A foreign window in the shape the plugin API and UI consume (logical px).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetInfo {
    pub id: String,
    pub app_name: String,
    pub title: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub minimized: bool,
}

/// Current sitting state, mirrored to the plugin API (`ctx.window`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SittingStatus {
    pub attached: bool,
    pub target: Option<TargetInfo>,
    pub offset_x: f64,
    pub offset_y: f64,
    /// Whether this platform/session can enumerate foreign windows at all
    /// (false on Wayland).
    pub supported: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SittingEvent {
    status: SittingStatus,
    reason: Option<String>,
}

/// Live attachment. Guarded by [`WindowSittingState::attachment`].
struct Attachment {
    target_id: String,
    /// Logical companion px from the target's left edge to the companion's
    /// left edge.
    offset_x: f64,
    /// Logical companion px added to the "bottom edge on the target's top
    /// edge" seat. Positive values overlap the target window.
    offset_y: f64,
    /// Last position the follower itself applied; `None` after a drag so the
    /// next tick does not mistake the user's move for follower lag.
    last_set: Option<(f64, f64)>,
    /// Set while the user drags the companion: the follower stops fighting the
    /// drag, and on resume the offsets are re-fitted from where it landed.
    paused: bool,
}

#[derive(Default)]
pub struct WindowSittingState {
    attachment: Mutex<Option<Attachment>>,
    /// Companion position before attaching, restored when the target closes.
    saved_position: Mutex<Option<(f64, f64)>>,
    /// Bumped on every attach/detach; a follower thread exits as soon as the
    /// generation it was started with is stale.
    generation: AtomicU64,
}

// ---------------------------------------------------------------------------
// Commands (thin wrappers around the functions below)
// ---------------------------------------------------------------------------

#[tauri::command(rename_all = "snake_case")]
pub fn window_sit_list(app: AppHandle) -> Result<Vec<TargetInfo>, String> {
    list_targets(&app)
}

#[tauri::command(rename_all = "snake_case")]
pub fn window_sit_attach(
    app: AppHandle,
    target_id: String,
    offset_x: Option<f64>,
    offset_y: Option<f64>,
) -> Result<SittingStatus, String> {
    attach(&app, &target_id, offset_x, offset_y)
}

#[tauri::command(rename_all = "snake_case")]
pub fn window_sit_detach(app: AppHandle) -> Result<SittingStatus, String> {
    detach(&app)
}

#[tauri::command(rename_all = "snake_case")]
pub fn window_sit_status(app: AppHandle) -> SittingStatus {
    status(&app)
}

#[tauri::command(rename_all = "snake_case")]
pub fn window_sit_set_offset(
    app: AppHandle,
    offset_x: f64,
    offset_y: f64,
) -> Result<SittingStatus, String> {
    set_offset(&app, offset_x, offset_y)
}

/// Pause following while the user drags the avatar, then re-fit the seat
/// offsets from where it landed. Called by the core frontend's drag-react
/// wiring, not by plugins.
#[tauri::command(rename_all = "snake_case")]
pub fn window_sit_set_paused(app: AppHandle, paused: bool) -> Result<(), String> {
    set_paused(&app, paused)
}

/// Called when a drag of the avatar ends: stick to the topmost foreign window
/// under the companion (the automatic trigger — drag the character onto a
/// window), or release when dropped off every window. `seat_offset` is the
/// distance in logical px from the companion's bottom edge to the avatar's
/// lowest visible pixel, so the character's feet land on the target's top
/// edge.
#[tauri::command(rename_all = "snake_case")]
pub fn window_sit_stick(
    app: AppHandle,
    seat_offset: Option<f64>,
) -> Result<SittingStatus, String> {
    stick(&app, seat_offset)
}

// ---------------------------------------------------------------------------
// Shared implementation (also used by the plugin capability bridge)
// ---------------------------------------------------------------------------

/// Visible foreign windows, front-to-back.
pub fn list_targets(app: &AppHandle) -> Result<Vec<TargetInfo>, String> {
    let win = main_window(app)?;
    let scale = win.scale_factor().map_err(|e| e.to_string())?;
    let mut targets: Vec<TargetInfo> = platform::list_targets()?
        .iter()
        .map(|raw| target_info(raw, scale))
        .collect();
    targets.truncate(200);
    Ok(targets)
}

/// Attach the companion to `target_id`. Missing offsets default to
/// horizontally centered, bottom edge on the target's top edge.
pub fn attach(
    app: &AppHandle,
    target_id: &str,
    offset_x: Option<f64>,
    offset_y: Option<f64>,
) -> Result<SittingStatus, String> {
    let win = main_window(app)?;
    let scale = win.scale_factor().map_err(|e| e.to_string())?;
    let Some(raw) = platform::target(target_id) else {
        return Err("that window is no longer open".into());
    };
    if raw.minimized {
        return Err("that window is minimized".into());
    }
    let target = target_info(&raw, scale);
    let (_x, _y, width, _height) = companion_rect(&win)?;
    let offset_x = offset_x.unwrap_or((target.width - width) / 2.0);
    let offset_y = offset_y.unwrap_or(0.0);
    attach_with_offsets(app, target_id, offset_x, offset_y)
}

/// Perch on `target_id` with explicit logical offsets. Shared by the manual
/// attach command and the automatic drag-and-drop path ([`stick`]).
fn attach_with_offsets(
    app: &AppHandle,
    target_id: &str,
    offset_x: f64,
    offset_y: f64,
) -> Result<SittingStatus, String> {
    let win = main_window(app)?;
    let (x, y, _width, _height) = companion_rect(&win)?;

    // Keep the always-on-top guarantee explicit while sitting; the frontend
    // re-applies the user's preference on detach.
    win.set_always_on_top(true).map_err(|e| e.to_string())?;
    // Stop following every Space while sitting: the companion belongs to the
    // target window's Space now — with CanJoinAllSpaces it would tag along
    // when the user swipes to another desktop view, floating there detached
    // from its perch. The frontend restores the follow-Spaces pref on detach
    // (it receives the sitting event).
    let _ = crate::set_main_follow_spaces(app, false);

    let state = app.state::<WindowSittingState>();
    {
        let mut saved = state.saved_position.lock().unwrap();
        if saved.is_none() {
            *saved = Some((x, y));
        }
    }
    {
        let mut guard = state.attachment.lock().unwrap();
        *guard = Some(Attachment {
            target_id: target_id.to_string(),
            offset_x,
            offset_y,
            last_set: None,
            paused: false,
        });
    }
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    spawn_follower(app.clone(), generation);

    println!(
        "[window_sitting] attached to {target_id} offsets=({offset_x:.1}, {offset_y:.1})"
    );
    let status = status(app);
    emit_status(app, status.clone(), Some("attached"));
    Ok(status)
}

/// Stick to the topmost foreign window under the companion's body (or the
/// cursor). A first attach perches the avatar on top of that window: feet on
/// its top edge, horizontally centered. Dropping it on the window it is
/// already attached to keeps the exact drop position instead, so dragging a
/// perched avatar fine-tunes the seat. Dropping off every window releases the
/// current target.
pub fn stick(app: &AppHandle, seat_offset: Option<f64>) -> Result<SittingStatus, String> {
    let win = main_window(app)?;
    let scale = win.scale_factor().map_err(|e| e.to_string())?;
    let rect = companion_rect(&win)?;
    let cursor = platform::cursor_position().map(|point| to_logical_point(point, scale));
    let targets = platform::list_targets()?;

    if let Some(target) = find_target_at(rect, cursor, &targets, scale) {
        let same_target = {
            let state = app.state::<WindowSittingState>();
            let guard = state.attachment.lock().unwrap();
            guard
                .as_ref()
                .map(|attachment| attachment.target_id == target.id)
                .unwrap_or(false)
        };
        let (offset_x, offset_y) = if same_target {
            // Fine-tuning an existing perch: keep exactly where it was dropped.
            (rect.0 - target.x, rect.1 - (target.y - rect.3))
        } else {
            // First attach to this window: stay where the user dropped it
            // (horizontal offset from the drop), and lift the companion so
            // the avatar's feet land on the window's top edge only when the
            // feet were visibly above it at the drop.
            (
                rect.0 - target.x,
                seat_lift(rect.3, seat_offset, rect.1 - (target.y - rect.3)),
            )
        };
        println!(
            "[window_sitting] stick on {} {:?} (same target: {same_target}, seat offset: {seat_offset:?})",
            target.app_name, target.title
        );
        return attach_with_offsets(app, &target.id, offset_x, offset_y);
    }

    let attached = {
        let state = app.state::<WindowSittingState>();
        let guard = state.attachment.lock().unwrap();
        guard.is_some()
    };
    if attached {
        println!("[window_sitting] stick: no window under the avatar, released");
        detach_internal(app, "dropped_off_window", false);
    } else {
        println!(
            "[window_sitting] stick: no window under the avatar ({} candidate(s))",
            targets.len()
        );
    }
    Ok(status(app))
}

/// Release the target. The companion stays where it is (the user let go);
/// the frontend re-applies the always-on-top preference from the event.
pub fn detach(app: &AppHandle) -> Result<SittingStatus, String> {
    detach_internal(app, "released", false);
    Ok(status(app))
}

pub fn set_offset(app: &AppHandle, offset_x: f64, offset_y: f64) -> Result<SittingStatus, String> {
    let state = app.state::<WindowSittingState>();
    {
        let mut guard = state.attachment.lock().unwrap();
        if let Some(attachment) = guard.as_mut() {
            attachment.offset_x = offset_x;
            attachment.offset_y = offset_y;
        }
    }
    Ok(status(app))
}

/// Pause/resume following around a user drag. On resume the offsets are
/// recomputed from the companion's actual position, so dragging is how the
/// user fine-tunes the perch.
pub fn set_paused(app: &AppHandle, paused: bool) -> Result<(), String> {
    let state = app.state::<WindowSittingState>();
    if paused {
        if let Some(attachment) = state.attachment.lock().unwrap().as_mut() {
            attachment.paused = true;
        }
        return Ok(());
    }

    let target_id = {
        let guard = state.attachment.lock().unwrap();
        match guard.as_ref() {
            Some(attachment) => attachment.target_id.clone(),
            None => return Ok(()),
        }
    };
    let win = main_window(app)?;
    let scale = win.scale_factor().map_err(|e| e.to_string())?;
    let (x, y, _width, height) = companion_rect(&win)?;
    let Some(raw) = platform::target(&target_id) else {
        return Ok(());
    };
    let target = to_logical(raw.bounds, scale);
    let mut guard = state.attachment.lock().unwrap();
    if let Some(attachment) = guard.as_mut() {
        attachment.offset_x = x - target.x;
        attachment.offset_y = y - (target.y - height);
        attachment.last_set = None;
        attachment.paused = false;
    }
    Ok(())
}

pub fn status(app: &AppHandle) -> SittingStatus {
    let supported = platform::supported();
    let state = app.state::<WindowSittingState>();
    let snapshot = {
        let guard = state.attachment.lock().unwrap();
        guard
            .as_ref()
            .map(|attachment| (attachment.target_id.clone(), attachment.offset_x, attachment.offset_y))
    };
    let Some((target_id, offset_x, offset_y)) = snapshot else {
        return SittingStatus {
            attached: false,
            target: None,
            offset_x: 0.0,
            offset_y: 0.0,
            supported,
        };
    };
    let target = crate::avatar_windows::primary_avatar_window(app)
        .and_then(|win| win.scale_factor().ok())
        .and_then(|scale| platform::target(&target_id).map(|raw| target_info(&raw, scale)));
    SittingStatus {
        attached: true,
        target,
        offset_x,
        offset_y,
        supported,
    }
}

// ---------------------------------------------------------------------------
// Follower thread
// ---------------------------------------------------------------------------

fn spawn_follower(app: AppHandle, generation: u64) {
    let _ = std::thread::Builder::new()
        .name("window-sitting".into())
        .spawn(move || loop {
            std::thread::sleep(FOLLOW_INTERVAL);

            let state = app.state::<WindowSittingState>();
            if state.generation.load(Ordering::SeqCst) != generation {
                break;
            }
            let Some(win) = crate::avatar_windows::primary_avatar_window(&app) else {
                detach_internal(&app, "avatar_closed", true);
                break;
            };
            let Ok(scale) = win.scale_factor() else { continue };
            let snapshot = {
                let guard = state.attachment.lock().unwrap();
                match guard.as_ref() {
                    Some(attachment) => Some((
                        attachment.target_id.clone(),
                        attachment.offset_x,
                        attachment.offset_y,
                        attachment.last_set,
                        attachment.paused,
                    )),
                    None => None,
                }
            };
            let Some((target_id, offset_x, offset_y, last_set, paused)) = snapshot else {
                break;
            };
            if paused {
                continue;
            }

            let Some(raw) = platform::target(&target_id) else {
                // The window closed: release and put the avatar back where it
                // was before it started sitting.
                detach_internal(&app, "target_closed", true);
                break;
            };
            if raw.minimized {
                // Park at the last position; following resumes when the
                // target is restored.
                continue;
            }

            let Ok((_x, _y, _width, height)) = companion_rect(&win) else {
                continue;
            };
            let target = target_info(&raw, scale);
            // Follow exactly: no work-area clamping. A window near the screen
            // top puts the perch at a negative y; clamping would yank the
            // companion fully on-screen and visibly slide the avatar off the
            // window's edge right after it sits. The companion is transparent
            // and the avatar stands at its bottom, so extending past the
            // screen top is the correct "sitting on a high window" look.
            let (next_x, next_y) = seat_position(&target, height, offset_x, offset_y);

            if let Some((last_x, last_y)) = last_set {
                if (next_x - last_x).abs() < 0.5 && (next_y - last_y).abs() < 0.5 {
                    continue;
                }
            }
            {
                let mut guard = state.attachment.lock().unwrap();
                let Some(attachment) = guard.as_mut() else { break };
                attachment.last_set = Some((next_x, next_y));
            }
            let win2 = win.clone();
            let _ = app.run_on_main_thread(move || {
                let _ = win2.set_position(LogicalPosition::new(next_x, next_y));
            });
        });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    crate::avatar_windows::primary_avatar_window(app)
        .ok_or_else(|| "avatar window not found".to_string())
}

/// Companion outer rect in logical px: (x, y, width, height).
fn companion_rect(win: &WebviewWindow) -> Result<(f64, f64, f64, f64), String> {
    let scale = win.scale_factor().map_err(|e| e.to_string())?;
    let pos = win.outer_position().map_err(|e| e.to_string())?.to_logical::<f64>(scale);
    let size = win.outer_size().map_err(|e| e.to_string())?.to_logical::<f64>(scale);
    Ok((pos.x, pos.y, size.width, size.height))
}

/// Where the companion goes so its bottom edge sits on the target's top edge:
/// `x = target.x + offset_x`, `y = target.y - companion_height + offset_y`.
fn seat_position(
    target: &TargetInfo,
    companion_height: f64,
    offset_x: f64,
    offset_y: f64,
) -> (f64, f64) {
    (target.x + offset_x, target.y - companion_height + offset_y)
}

/// Vertical seat lift for a first attach: the companion's bottom edge must
/// rise above the target's top edge by exactly `seat_offset` (the distance
/// from the companion's bottom edge to the avatar's lowest visible pixel) so
/// the feet land on the edge. `current` is the offset the drop itself would
/// produce; when the feet already sit at or below the edge (drop overlap is
/// within the measured feet distance), keep it instead of yanking the
/// companion up. Falls back to keeping the drop when no measurement exists.
fn seat_lift(companion_height: f64, seat_offset: Option<f64>, current: f64) -> f64 {
    let Some(seat) = seat_offset else {
        return current;
    };
    let seat = seat.clamp(0.0, companion_height);
    // Drop offset below -seat means the companion's bottom edge is above the
    // target's top edge by more than the feet distance: the feet float above
    // the window, lift the companion onto it. Anything else already touches.
    if current < -seat {
        -seat
    } else {
        current
    }
}

fn target_info(raw: &RawTarget, scale: f64) -> TargetInfo {
    let bounds = to_logical(raw.bounds, scale);
    TargetInfo {
        id: raw.id.clone(),
        app_name: raw.app_name.clone(),
        title: raw.title.clone(),
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        minimized: raw.minimized,
    }
}

fn to_logical(bounds: Bounds, scale: f64) -> Bounds {
    if platform::BOUNDS_ARE_LOGICAL {
        return bounds;
    }
    let scale = if scale > 0.0 { scale } else { 1.0 };
    Bounds {
        x: bounds.x / scale,
        y: bounds.y / scale,
        width: bounds.width / scale,
        height: bounds.height / scale,
    }
}

fn to_logical_point(point: (f64, f64), scale: f64) -> (f64, f64) {
    if platform::BOUNDS_ARE_LOGICAL {
        return point;
    }
    let scale = if scale > 0.0 { scale } else { 1.0 };
    (point.0 / scale, point.1 / scale)
}

/// Topmost (first in z-order) foreign window the dropped companion could sit
/// on. Only windows touching the avatar's FEET count: standing *in front of*
/// a window (body overlapping it, feet above its top edge) is not sitting on
/// it, so body probes must not match that window — otherwise dragging the
/// avatar over the middle of a window would stick to it. Windows whose top
/// edge is within the bottom band of the companion (feet resting on the edge
/// or slightly sunk into it) qualify; so does the window under the cursor,
/// which covers "drop while the feet band misses the edge by a few px".
fn find_target_at(
    rect: (f64, f64, f64, f64),
    cursor: Option<(f64, f64)>,
    targets: &[RawTarget],
    scale: f64,
) -> Option<TargetInfo> {
    for (px, py) in probe_points(rect, cursor) {
        for raw in targets {
            if raw.minimized {
                continue;
            }
            let bounds = to_logical(raw.bounds, scale);
            if px >= bounds.x
                && px < bounds.x + bounds.width
                && py >= bounds.y
                && py < bounds.y + bounds.height
            {
                // The window's top edge must be near the avatar's feet: a
                // window spanning the avatar's body (its top edge far above
                // the feet) is one the avatar is merely in front of.
                let feet_y = rect.1 + rect.3;
                if bounds.y >= feet_y - FOOT_SEAT_SLACK {
                    return Some(target_info(raw, scale));
                }
            }
        }
    }
    None
}

/// How far above the companion's bottom edge a window's top edge may sit and
/// still count as "feet on this window" (the feet overlap the edge slightly,
/// and the seat is adjusted so the avatar stands on it).
const FOOT_SEAT_SLACK: f64 = 24.0;

/// Points of the companion window tested against the window list, in order:
/// just below the bottom edge (feet resting on the target's top edge), the
/// feet band itself, and the cursor.
fn probe_points(rect: (f64, f64, f64, f64), cursor: Option<(f64, f64)>) -> Vec<(f64, f64)> {
    let (x, y, width, height) = rect;
    let center_x = x + width / 2.0;
    let feet_y = y + height;
    let mut probes = vec![
        (center_x, feet_y + 4.0),
        (center_x, feet_y - FOOT_SEAT_SLACK / 2.0),
    ];
    if let Some(cursor) = cursor {
        probes.push(cursor);
    }
    probes
}

fn emit_status(app: &AppHandle, status: SittingStatus, reason: Option<&str>) {
    let _ = app.emit(
        SITTING_EVENT,
        SittingEvent {
            status,
            reason: reason.map(str::to_string),
        },
    );
}

/// Clear the attachment, stop its follower and optionally restore the
/// pre-attach position. `restore` is used when the target disappeared (the
/// avatar should not be stranded mid-air) but not when the user releases it.
fn detach_internal(app: &AppHandle, reason: &str, restore: bool) {
    let state = app.state::<WindowSittingState>();
    let had_attachment = {
        let mut guard = state.attachment.lock().unwrap();
        guard.take().is_some()
    };
    if had_attachment {
        println!("[window_sitting] detached ({reason}, restore: {restore})");
    }
    state.generation.fetch_add(1, Ordering::SeqCst);
    let saved = state.saved_position.lock().unwrap().take();
    if restore {
        if let (Some((x, y)), Some(win)) =
            (saved, crate::avatar_windows::primary_avatar_window(app))
        {
            let win2 = win.clone();
            let _ = app.run_on_main_thread(move || {
                let _ = win2.set_position(LogicalPosition::new(x, y));
            });
        }
    }
    if had_attachment {
        emit_status(app, status(app), Some(reason));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> TargetInfo {
        TargetInfo {
            id: "t".into(),
            app_name: "Notes".into(),
            title: "Wishlist".into(),
            x: 300.0,
            y: 500.0,
            width: 600.0,
            height: 400.0,
            minimized: false,
        }
    }

    #[test]
    fn seat_puts_companion_bottom_on_target_top() {
        let (x, y) = seat_position(&target(), 750.0, 60.0, 0.0);
        assert_eq!(x, 360.0);
        assert_eq!(y, -250.0);
    }

    #[test]
    fn seat_offset_overlaps_the_target() {
        let (_, y) = seat_position(&target(), 750.0, 0.0, 40.0);
        assert_eq!(y, -210.0);
    }

    #[test]
    fn seat_lift_raises_floating_feet_onto_the_edge() {
        // Feet are 95px tall (measured seat offset). The drop left the
        // companion's bottom edge 200px above the window's top edge, so the
        // feet float: lift to exactly -seat.
        assert_eq!(seat_lift(750.0, Some(95.0), -200.0), -95.0);
    }

    #[test]
    fn seat_lift_keeps_a_drop_that_already_touches() {
        // Bottom edge overlapping the window (offset >= -seat): keep the drop.
        assert_eq!(seat_lift(750.0, Some(95.0), -50.0), -50.0);
        assert_eq!(seat_lift(750.0, Some(95.0), 0.0), 0.0);
    }

    #[test]
    fn seat_lift_without_measurement_keeps_the_drop() {
        assert_eq!(seat_lift(750.0, None, -200.0), -200.0);
    }

    #[test]
    fn seat_lift_clamps_impossible_measurements() {
        // A seat beyond the companion height clamps to the height (avatar
        // fills the whole window); a drop deeper than -seat still lifts.
        assert_eq!(seat_lift(750.0, Some(5000.0), -900.0), -750.0);
    }

    fn raw_target(id: &str, bounds: Bounds) -> RawTarget {
        RawTarget {
            id: id.into(),
            app_name: id.into(),
            title: id.into(),
            bounds,
            minimized: false,
        }
    }

    #[test]
    fn probes_cover_edge_band_and_cursor() {
        let probes = probe_points((100.0, 200.0, 480.0, 750.0), Some((120.0, 220.0)));
        assert_eq!(probes[0], (340.0, 954.0)); // just below the bottom edge
        assert_eq!(probes[1], (340.0, 938.0)); // feet band
        assert_eq!(probes[2], (120.0, 220.0)); // cursor
    }

    #[test]
    fn find_target_at_returns_the_topmost_window_at_the_avatar_feet() {
        // A tall window whose top edge is at the companion's bottom edge: the
        // feet rest on it.
        let tall = Bounds {
            x: 0.0,
            y: 950.0,
            width: 1000.0,
            height: 800.0,
        };
        let targets = vec![raw_target("tall", tall)];
        let hit = find_target_at((200.0, 200.0, 480.0, 750.0), None, &targets, 1.0).unwrap();
        assert_eq!(hit.id, "tall");
    }

    #[test]
    fn find_target_at_ignores_a_window_the_avatar_stands_in_front_of() {
        // Same tall window, but the companion is higher up: its body overlaps
        // the window's top area while the feet are far above it.
        let tall = Bounds {
            x: 0.0,
            y: 400.0,
            width: 1000.0,
            height: 800.0,
        };
        let targets = vec![raw_target("tall", tall)];
        // Companion bottom edge at 950, window top at 400: body in front of
        // the window, feet nowhere near its top edge.
        assert!(find_target_at((200.0, 200.0, 480.0, 750.0), None, &targets, 1.0).is_none());
    }

    #[test]
    fn find_target_at_uses_the_cursor_when_only_it_is_over_a_window() {
        let small = Bounds {
            x: 900.0,
            y: 900.0,
            width: 300.0,
            height: 100.0,
        };
        let targets = vec![raw_target("small", small)];
        // Companion is far away from the small window; only the cursor is on it.
        assert!(find_target_at((0.0, 0.0, 480.0, 750.0), Some((1000.0, 950.0)), &targets, 1.0).is_some());
    }

    #[test]
    fn find_target_at_is_none_when_dropped_on_the_desktop() {
        let small = Bounds {
            x: 0.0,
            y: 0.0,
            width: 300.0,
            height: 300.0,
        };
        let targets = vec![raw_target("small", small)];
        assert!(
            find_target_at((800.0, 500.0, 480.0, 750.0), Some((900.0, 900.0)), &targets, 1.0)
                .is_none()
        );
    }

    /// Manual smoke test against the real desktop session: prints the windows
    /// the picker would list, checks per-window lookup (the follower's tick)
    /// and the cursor probe. Run with
    /// `cargo test platform_lists_windows -- --ignored --nocapture`.
    #[test]
    #[ignore = "requires a live desktop session"]
    fn platform_lists_windows() {
        let targets = platform::list_targets().expect("platform list_targets");
        println!("{} target window(s):", targets.len());
        for target in targets.iter().take(30) {
            println!(
                "  {} {:?} {:?} {:?}",
                target.id, target.app_name, target.title, target.bounds
            );
        }
        assert!(
            !targets.is_empty(),
            "expected at least one visible app window in this session"
        );
        // The follower re-queries one window by id every tick; it must find
        // the same window (a None here would detach immediately).
        let tracked = platform::target(&targets[0].id).expect("target lookup");
        println!(
            "tracked {}: {:?} {:?} minimized={}",
            tracked.id, tracked.app_name, tracked.title, tracked.minimized
        );
        assert_eq!(tracked.id, targets[0].id);
        // Cursor probe used for the fallback drop point.
        println!("cursor: {:?}", platform::cursor_position());
    }
}
