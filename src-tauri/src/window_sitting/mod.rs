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

/// Which part of the avatar is actually resting on the foreign window edge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ContactKind {
    Seat,
    Feet,
}

impl ContactKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Seat => "seat",
            Self::Feet => "feet",
        }
    }
}

/// Latest pelvis/contact geometry reported by the primary avatar webview.
#[derive(Debug, Clone, Copy)]
struct SeatAnchor {
    x: f64,
    y: f64,
    height: f64,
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
    /// `"seat"` when the pelvis is aligned to the edge, `"feet"` for the
    /// older standing feet-perch.
    pub mode: String,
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
    /// Whether this attachment uses the seated pelvis contact or feet.
    mode: ContactKind,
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
    /// Most recent projected seat anchor from the avatar renderer.
    seat_anchor: Mutex<Option<SeatAnchor>>,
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

/// Cache the avatar renderer's projected pelvis contact point. The webview
/// reports this slowly while idle; drag-to-stick passes a fresh point directly
/// to [`window_sit_stick`].
#[tauri::command(rename_all = "snake_case")]
pub fn window_sit_report_seat(
    app: AppHandle,
    seat_x: f64,
    seat_y: f64,
    height: f64,
) -> Result<(), String> {
    if !seat_x.is_finite()
        || !seat_y.is_finite()
        || !height.is_finite()
        || height <= 0.0
        || height > 20_000.0
    {
        return Err("invalid seat anchor".into());
    }
    let state = app.state::<WindowSittingState>();
    *state.seat_anchor.lock().unwrap() = Some(SeatAnchor {
        x: seat_x,
        y: seat_y,
        height,
    });
    Ok(())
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
/// window), or release when dropped off every window. `seat_x/seat_y` are the
/// projected pelvis contact; `feet_y` is the lowest opaque avatar row. The
/// matched contact is snapped to the target's top edge.
#[tauri::command(rename_all = "snake_case")]
pub fn window_sit_stick(
    app: AppHandle,
    seat_x: Option<f64>,
    seat_y: Option<f64>,
    feet_y: Option<f64>,
) -> Result<SittingStatus, String> {
    stick(&app, seat_x, seat_y, feet_y)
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
    let (_x, _y, width, height) = companion_rect(&win)?;
    let anchor = {
        let state = app.state::<WindowSittingState>();
        let guard = state.seat_anchor.lock().unwrap();
        *guard
    };
    let (default_x, default_y) = default_seat_offsets(&target, width, height, anchor);
    let offset_x = offset_x.unwrap_or(default_x);
    let offset_y = offset_y.unwrap_or(default_y);
    attach_with_offsets(app, &target_id, offset_x, offset_y, ContactKind::Seat)
}

/// Perch on `target_id` with explicit logical offsets. Shared by the manual
/// attach command and the automatic drag-and-drop path ([`stick`]).
fn attach_with_offsets(
    app: &AppHandle,
    target_id: &str,
    offset_x: f64,
    offset_y: f64,
    mode: ContactKind,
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
            mode,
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

/// Stick to the topmost foreign window under the avatar's seat/feet contact
/// point (or the cursor). A first attach snaps the reported contact point to
/// the target's top edge. Dropping it on the window it is already attached to
/// keeps the exact drop position instead, so dragging a perched avatar
/// fine-tunes the seat. Dropping off every window releases the current target.
pub fn stick(
    app: &AppHandle,
    seat_x: Option<f64>,
    seat_y: Option<f64>,
    feet_y: Option<f64>,
) -> Result<SittingStatus, String> {
    let win = main_window(app)?;
    let scale = win.scale_factor().map_err(|e| e.to_string())?;
    let rect = companion_rect(&win)?;
    let cursor = platform::cursor_position().map(|point| to_logical_point(point, scale));
    let targets = platform::list_targets()?;

    let seat = match (seat_x, seat_y) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => Some(ContactPoint {
            x: rect.0 + x,
            y: rect.1 + y,
            local_y: y,
            kind: ContactKind::Seat,
        }),
        _ => Some(ContactPoint {
            x: rect.0 + rect.2 / 2.0,
            y: rect.1 + rect.3 * (1.0 - DEFAULT_SEAT_CONTACT_RATIO),
            local_y: rect.3 * (1.0 - DEFAULT_SEAT_CONTACT_RATIO),
            kind: ContactKind::Seat,
        }),
    };
    let feet_local_y = feet_y
        .filter(|y| y.is_finite() && *y >= 0.0 && *y <= rect.3)
        .unwrap_or(rect.3);
    let feet = ContactPoint {
        x: rect.0 + rect.2 / 2.0,
        y: rect.1 + feet_local_y,
        local_y: feet_local_y,
        kind: ContactKind::Feet,
    };

    let found = find_target_at(rect, cursor, &targets, scale, seat.as_ref(), &feet);
    if let Some((target, contact_kind, contact_local_y)) = found {
        let existing_mode = {
            let state = app.state::<WindowSittingState>();
            let guard = state.attachment.lock().unwrap();
            guard.as_ref().map(|attachment| attachment.mode)
        };
        let same_target = {
            let state = app.state::<WindowSittingState>();
            let guard = state.attachment.lock().unwrap();
            guard
                .as_ref()
                .map(|attachment| attachment.target_id == target.id)
                .unwrap_or(false)
        };
        let (offset_x, offset_y, mode) = if same_target {
            // Fine-tuning an existing perch: keep exactly where it was dropped
            // and preserve whether it was a seat or feet attachment.
            (
                rect.0 - target.x,
                rect.1 - (target.y - rect.3),
                existing_mode.unwrap_or(contact_kind),
            )
        } else {
            // First attach to this window: preserve the horizontal drop, and
            // place the reported contact point on the target's top edge.
            (
                rect.0 - target.x,
                (rect.3 - contact_local_y).clamp(0.0, rect.3),
                contact_kind,
            )
        };
        println!(
            "[window_sitting] stick on {} {:?} (same target: {same_target}, mode: {:?}, contact_y: {contact_local_y:.1})",
            target.app_name, target.title, mode
        );
        return attach_with_offsets(app, &target.id, offset_x, offset_y, mode);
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
        guard.as_ref().map(|attachment| {
            (
                attachment.target_id.clone(),
                attachment.offset_x,
                attachment.offset_y,
                attachment.mode,
            )
        })
    };
    let Some((target_id, offset_x, offset_y, mode)) = snapshot else {
        return SittingStatus {
            attached: false,
            target: None,
            offset_x: 0.0,
            offset_y: 0.0,
            mode: ContactKind::Seat.as_str().to_string(),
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
        mode: mode.as_str().to_string(),
        supported,
    }
}

// ---------------------------------------------------------------------------
// Follower thread
// ---------------------------------------------------------------------------

fn spawn_follower(app: AppHandle, generation: u64) {
    let _ = std::thread::Builder::new()
        .name("window-sitting".into())
        .spawn(move || {
            println!("[window_sitting] follower started (generation {generation})");
            loop {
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
        }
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

/// Fallback pelvis position when the renderer has not reported an anchor yet.
/// The demo camera/root lift puts the hips a little above the window midpoint.
const DEFAULT_SEAT_CONTACT_RATIO: f64 = 0.47;

/// Default manual-attach offsets: center the pelvis over the target and place
/// it on the target's top edge. Falls back to centering the whole window when
/// no renderer anchor is available yet.
fn default_seat_offsets(
    target: &TargetInfo,
    width: f64,
    height: f64,
    anchor: Option<SeatAnchor>,
) -> (f64, f64) {
    if let Some(anchor) = anchor {
        let height_matches = (anchor.height - height).abs() <= (height * 0.1).max(24.0);
        if height_matches
            && anchor.x.is_finite()
            && anchor.y.is_finite()
            && (0.0..=height).contains(&anchor.y)
        {
            let offset_x = target.width / 2.0 - anchor.x;
            let offset_y = (height - anchor.y).clamp(0.0, height);
            return (offset_x, offset_y);
        }
    }
    (
        (target.width - width) / 2.0,
        height * DEFAULT_SEAT_CONTACT_RATIO,
    )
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

/// A candidate contact point in global logical screen coordinates.
#[derive(Debug, Clone, Copy)]
struct ContactPoint {
    x: f64,
    y: f64,
    /// Y relative to the companion window's top-left, used to compute the
    /// final seat offset after a match.
    local_y: f64,
    kind: ContactKind,
}

/// Vertical snap band for the pelvis/seat contact. The projected hip point is
/// inside the body, so a slightly larger band tolerates pose/camera tuning.
const SEAT_EDGE_SLACK: f64 = 72.0;

/// Vertical snap band for the feet contact (standing perch).
const FOOT_EDGE_SLACK: f64 = 28.0;

/// Topmost (first in z-order) foreign window whose top edge is near one of the
/// avatar's contact points. Seat contact matches a true seated drop; feet
/// contact preserves the older standing-on-edge behavior. A window spanning
/// the avatar's whole body but with its top edge far above both contacts is
/// rejected, so dropping the avatar in the middle of a window does not attach.
fn find_target_at(
    _rect: (f64, f64, f64, f64),
    cursor: Option<(f64, f64)>,
    targets: &[RawTarget],
    scale: f64,
    seat: Option<&ContactPoint>,
    feet: &ContactPoint,
) -> Option<(TargetInfo, ContactKind, f64)> {
    let contacts: [(ContactPoint, f64); 2] = [
        (seat.copied().unwrap_or(*feet), SEAT_EDGE_SLACK),
        (*feet, FOOT_EDGE_SLACK),
    ];
    let seat_available = seat.is_some();

    for raw in targets {
        if raw.minimized {
            continue;
        }
        let bounds = to_logical(raw.bounds, scale);
        let cursor_inside = cursor.is_some_and(|(cx, cy)| {
            cx >= bounds.x
                && cx < bounds.x + bounds.width
                && cy >= bounds.y
                && cy < bounds.y + bounds.height
        });

        for (index, (contact, slack)) in contacts.iter().enumerate() {
            // The first slot is the seat candidate only when a seat anchor was
            // reported; without it, don't accidentally treat the feet as seat.
            if index == 0 && !seat_available {
                continue;
            }
            let horizontal = (contact.x >= bounds.x - 12.0
                && contact.x <= bounds.x + bounds.width + 12.0)
                || cursor_inside;
            if !horizontal {
                continue;
            }
            if (bounds.y - contact.y).abs() <= *slack {
                return Some((
                    target_info(raw, scale),
                    contact.kind,
                    contact.local_y,
                ));
            }
        }
    }
    None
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
    fn default_seat_offsets_center_the_window_without_an_anchor() {
        let target = target();
        let (x, y) = default_seat_offsets(&target, 480.0, 750.0, None);
        assert_eq!(x, 60.0);
        assert!((y - 750.0 * DEFAULT_SEAT_CONTACT_RATIO).abs() < f64::EPSILON);
    }

    #[test]
    fn default_seat_offsets_center_the_reported_pelvis() {
        let target = target();
        let anchor = SeatAnchor {
            x: 240.0,
            y: 400.0,
            height: 750.0,
        };
        let (x, y) = default_seat_offsets(&target, 480.0, 750.0, Some(anchor));
        assert_eq!(x, 60.0); // target center 600 - pelvis x 240
        assert_eq!(y, 350.0); // window height 750 - pelvis y 400
    }

    #[test]
    fn default_seat_offsets_ignore_an_anchor_from_another_window_size() {
        let target = target();
        let anchor = SeatAnchor {
            x: 240.0,
            y: 400.0,
            height: 375.0,
        };
        let (x, y) = default_seat_offsets(&target, 480.0, 750.0, Some(anchor));
        assert_eq!(x, 60.0);
        assert!((y - 750.0 * DEFAULT_SEAT_CONTACT_RATIO).abs() < f64::EPSILON);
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

    fn feet_contact(rect: (f64, f64, f64, f64), local_y: f64) -> ContactPoint {
        ContactPoint {
            x: rect.0 + rect.2 / 2.0,
            y: rect.1 + local_y,
            local_y,
            kind: ContactKind::Feet,
        }
    }

    fn seat_contact(
        rect: (f64, f64, f64, f64),
        local_x: f64,
        local_y: f64,
    ) -> ContactPoint {
        ContactPoint {
            x: rect.0 + local_x,
            y: rect.1 + local_y,
            local_y,
            kind: ContactKind::Seat,
        }
    }

    #[test]
    fn find_target_at_returns_the_window_at_the_avatar_feet() {
        // Companion top-left (200,200), height 750; the bottom/feet contact is
        // at global y=950, matching the target's top edge.
        let rect = (200.0, 200.0, 480.0, 750.0);
        let tall = Bounds {
            x: 0.0,
            y: 950.0,
            width: 1000.0,
            height: 800.0,
        };
        let targets = vec![raw_target("tall", tall)];
        let feet = feet_contact(rect, 750.0);
        let hit = find_target_at(rect, None, &targets, 1.0, None, &feet).unwrap();
        assert_eq!(hit.0.id, "tall");
        assert_eq!(hit.1, ContactKind::Feet);
        assert_eq!(hit.2, 750.0);
    }

    #[test]
    fn find_target_at_returns_a_seat_match_at_the_hips() {
        let rect = (200.0, 200.0, 480.0, 750.0);
        let seat = seat_contact(rect, 240.0, 400.0); // global (440,600)
        let window = Bounds {
            x: 0.0,
            y: 600.0,
            width: 1000.0,
            height: 800.0,
        };
        let targets = vec![raw_target("window", window)];
        let feet = feet_contact(rect, 655.0);
        let hit = find_target_at(rect, None, &targets, 1.0, Some(&seat), &feet).unwrap();
        assert_eq!(hit.0.id, "window");
        assert_eq!(hit.1, ContactKind::Seat);
        assert_eq!(hit.2, 400.0);
    }

    #[test]
    fn find_target_at_ignores_a_window_the_avatar_stands_in_front_of() {
        let rect = (200.0, 200.0, 480.0, 750.0);
        let seat = seat_contact(rect, 240.0, 400.0);
        let feet = feet_contact(rect, 655.0);
        let tall = Bounds {
            x: 0.0,
            y: 400.0,
            width: 1000.0,
            height: 800.0,
        };
        let targets = vec![raw_target("tall", tall)];
        // Target top is 200px above the seat and 405px above the feet.
        assert!(find_target_at(rect, None, &targets, 1.0, Some(&seat), &feet).is_none());
    }

    #[test]
    fn find_target_at_uses_cursor_horizontal_overlap_but_keeps_edge_rule() {
        let rect = (0.0, 0.0, 480.0, 750.0);
        let feet = feet_contact(rect, 750.0); // edge y=750
        let near_edge = Bounds {
            x: 900.0,
            y: 760.0,
            width: 300.0,
            height: 100.0,
        };
        let targets = vec![raw_target("near", near_edge)];
        // Contact x is far left, but the cursor is inside the target; the edge
        // is within the feet snap band.
        let hit = find_target_at(
            rect,
            Some((1000.0, 800.0)),
            &targets,
            1.0,
            None,
            &feet,
        )
        .unwrap();
        assert_eq!(hit.0.id, "near");

        let body_only = Bounds {
            x: 900.0,
            y: 900.0,
            width: 300.0,
            height: 100.0,
        };
        let targets = vec![raw_target("body", body_only)];
        // Cursor is over the window body, but its top edge is far from the
        // avatar's contact point, so this is not a sit/stand-on-edge drop.
        assert!(find_target_at(
            rect,
            Some((1000.0, 950.0)),
            &targets,
            1.0,
            None,
            &feet
        )
        .is_none());
    }

    #[test]
    fn find_target_at_is_none_when_dropped_on_the_desktop() {
        let rect = (800.0, 500.0, 480.0, 750.0);
        let feet = feet_contact(rect, 750.0);
        let small = Bounds {
            x: 0.0,
            y: 0.0,
            width: 300.0,
            height: 300.0,
        };
        let targets = vec![raw_target("small", small)];
        assert!(find_target_at(
            rect,
            Some((900.0, 900.0)),
            &targets,
            1.0,
            None,
            &feet
        )
        .is_none());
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
