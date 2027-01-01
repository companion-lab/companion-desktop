//! Dynamic VRM avatar windows.
//!
//! The app boots with Settings plus the default number of avatar windows.
//! Each VRM model window is a transparent frameless overlay labeled
//! `avatar-<n>`; additional windows are created on demand from Settings.
//! This module owns the label scheme, the small per-window state (an optional
//! pinned model id; `None` means "follow the active model") and the host
//! commands the Settings UI calls.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const AVATAR_PREFIX: &str = "avatar-";
pub const AVATAR_WINDOWS_CHANGED_EVENT: &str = "avatar-windows-changed";
pub const AVATAR_WINDOW_MODEL_CHANGED_EVENT: &str = "avatar-window-model-changed";

/// Number of avatar windows opened automatically when the app starts.
pub const DEFAULT_AVATAR_WINDOW_COUNT: u32 = 1;

/// Default avatar overlay size (logical px). Mirrors the old `main` window
/// config that used to live in tauri.conf.json.
const DEFAULT_WIDTH: f64 = 480.0;
const DEFAULT_HEIGHT: f64 = 750.0;
const MIN_WIDTH: f64 = 240.0;
const MIN_HEIGHT: f64 = 375.0;

/// Host-managed state for the dynamic avatar windows.
#[derive(Default)]
pub struct AvatarWindowState {
    /// Per-window pinned model id. `Some(label) -> None` means the window
    /// follows the active model; `Some(id)` pins it.
    models: Mutex<HashMap<String, Option<String>>>,
    /// Serializes label allocation + native window creation.
    spawn_lock: Mutex<()>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarWindowInfo {
    pub label: String,
    pub model_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelChangedPayload {
    label: String,
    model_id: Option<String>,
}

/// Numeric suffix of an `avatar-<n>` label (`n >= 1`), or None.
pub(crate) fn avatar_index(label: &str) -> Option<u32> {
    let n = label.strip_prefix(AVATAR_PREFIX)?.parse::<u32>().ok()?;
    (n >= 1).then_some(n)
}

pub(crate) fn is_avatar_label(label: &str) -> bool {
    avatar_index(label).is_some()
}

/// Keep only avatar labels, ordered by their numeric suffix so `avatar-2`
/// sorts before `avatar-10`.
pub(crate) fn sort_avatar_labels(mut labels: Vec<String>) -> Vec<String> {
    labels.retain(|label| is_avatar_label(label));
    labels.sort_by_key(|label| avatar_index(label).unwrap_or(u32::MAX));
    labels
}

/// Lowest unused `avatar-<n>` label.
pub(crate) fn next_avatar_label(existing: &[String]) -> String {
    let used: Vec<u32> = existing.iter().filter_map(|l| avatar_index(l)).collect();
    let mut n = 1u32;
    while used.contains(&n) {
        n += 1;
    }
    format!("{AVATAR_PREFIX}{n}")
}

pub(crate) fn avatar_labels(app: &AppHandle) -> Vec<String> {
    let labels: Vec<String> = app.webview_windows().keys().cloned().collect();
    sort_avatar_labels(labels)
}

/// The lowest-numbered avatar window, or None when no VRM window is open.
/// Core single-window APIs (ctx.window, window sitting, native cursor probes)
/// route here.
pub(crate) fn primary_avatar_window(app: &AppHandle) -> Option<WebviewWindow> {
    avatar_labels(app)
        .first()
        .and_then(|label| app.get_webview_window(label))
}

/// The position for the n-th avatar window: a cascade inside the primary
/// monitor's work area so several windows stay individually reachable.
fn cascade_position(app: &AppHandle, index: u32) -> Option<(f64, f64)> {
    let monitor = app.primary_monitor().ok().flatten()?;
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let x0 = work.position.x as f64 / scale;
    let y0 = work.position.y as f64 / scale;
    let w = work.size.width as f64 / scale;
    let h = work.size.height as f64 / scale;
    let step = index.saturating_sub(1) % 6;
    let x = x0 + 80.0 + step as f64 * 40.0;
    let y = y0 + 80.0 + step as f64 * 48.0;
    let max_x = (x0 + w - DEFAULT_WIDTH).max(x0);
    let max_y = (y0 + h - DEFAULT_HEIGHT).max(y0);
    Some((x.min(max_x), y.min(max_y)))
}

#[tauri::command(rename_all = "snake_case")]
pub fn avatar_window_spawn(app: AppHandle, model_id: Option<String>) -> Result<String, String> {
    spawn_avatar_window(&app, model_id)
}

/// Open the avatar windows that should exist immediately after launch.
///
/// Startup must remain usable if window creation fails, so errors are logged
/// rather than propagated through Tauri setup.
pub(crate) fn spawn_default_avatar_windows(app: &AppHandle) {
    for _ in 0..DEFAULT_AVATAR_WINDOW_COUNT {
        if let Err(error) = spawn_avatar_window(app, None) {
            eprintln!("[avatar_windows] default startup spawn failed: {error}");
            break;
        }
    }
}

fn spawn_avatar_window(app: &AppHandle, model_id: Option<String>) -> Result<String, String> {
    let state = app.state::<AvatarWindowState>();
    let _guard = state.spawn_lock.lock().map_err(|e| e.to_string())?;
    let label = next_avatar_label(&avatar_labels(app));
    let index = avatar_index(&label).unwrap_or(1);

    state
        .models
        .lock()
        .map_err(|e| e.to_string())?
        .insert(label.clone(), model_id);

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("companion")
        .inner_size(DEFAULT_WIDTH, DEFAULT_HEIGHT)
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        .resizable(true)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .accept_first_mouse(true);

    if let Some((x, y)) = cascade_position(app, index) {
        builder = builder.position(x, y);
    }

    let win = match builder.build() {
        Ok(win) => win,
        Err(e) => {
            if let Ok(mut models) = state.models.lock() {
                models.remove(&label);
            }
            return Err(e.to_string());
        }
    };

    #[cfg(target_os = "macos")]
    {
        crate::make_transparent(&win);
        crate::set_join_all_spaces(&win, true);
    }
    #[cfg(target_os = "windows")]
    {
        crate::configure_transparent_window(&win);
    }

    let _ = win.show();
    let _ = app.emit(AVATAR_WINDOWS_CHANGED_EVENT, ());
    Ok(label)
}

#[tauri::command(rename_all = "snake_case")]
pub fn avatar_window_list(app: AppHandle) -> Vec<AvatarWindowInfo> {
    let state = app.state::<AvatarWindowState>();
    let labels = avatar_labels(&app);
    let models = state.models.lock().ok();
    labels
        .into_iter()
        .map(|label| AvatarWindowInfo {
            model_id: models
                .as_ref()
                .and_then(|m| m.get(&label))
                .cloned()
                .flatten(),
            label,
        })
        .collect()
}

#[tauri::command(rename_all = "snake_case")]
pub fn avatar_window_close(app: AppHandle, label: String) -> Result<(), String> {
    if !is_avatar_label(&label) {
        return Err(format!("not an avatar window: {label}"));
    }
    let win = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("avatar window not found: {label}"))?;
    win.close().map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub fn avatar_window_focus(app: AppHandle, label: String) -> Result<(), String> {
    if !is_avatar_label(&label) {
        return Err(format!("not an avatar window: {label}"));
    }
    let win = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("avatar window not found: {label}"))?;
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub fn avatar_window_set_model(
    app: AppHandle,
    label: String,
    model_id: Option<String>,
) -> Result<(), String> {
    if !is_avatar_label(&label) {
        return Err(format!("not an avatar window: {label}"));
    }
    if app.get_webview_window(&label).is_none() {
        return Err(format!("avatar window not found: {label}"));
    }
    let state = app.state::<AvatarWindowState>();
    state
        .models
        .lock()
        .map_err(|e| e.to_string())?
        .insert(label.clone(), model_id.clone());
    app.emit(
        AVATAR_WINDOW_MODEL_CHANGED_EVENT,
        ModelChangedPayload { label, model_id },
    )
    .map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub fn avatar_window_get_model(app: AppHandle, label: String) -> Option<String> {
    let state = app.state::<AvatarWindowState>();
    let guard = state.models.lock().ok()?;
    guard.get(&label).cloned().flatten()
}

/// Drop a destroyed window from the state and tell Settings to refresh.
pub(crate) fn on_avatar_destroyed(app: &AppHandle, label: &str) {
    if let Ok(mut models) = app.state::<AvatarWindowState>().models.lock() {
        models.remove(label);
    }
    let _ = app.emit(AVATAR_WINDOWS_CHANGED_EVENT, ());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_avatar_labels() {
        assert_eq!(avatar_index("avatar-1"), Some(1));
        assert_eq!(avatar_index("avatar-42"), Some(42));
        assert_eq!(avatar_index("avatar-0"), None);
        assert_eq!(avatar_index("avatar-"), None);
        assert_eq!(avatar_index("avatar-x"), None);
        assert_eq!(avatar_index("settings"), None);
        assert_eq!(avatar_index("main"), None);
        assert!(is_avatar_label("avatar-3"));
        assert!(!is_avatar_label("avatar-3x"));
    }

    #[test]
    fn sorts_avatar_labels_numerically() {
        let labels = vec![
            "avatar-10".to_string(),
            "settings".to_string(),
            "avatar-2".to_string(),
            "avatar-1".to_string(),
        ];
        assert_eq!(
            sort_avatar_labels(labels),
            vec!["avatar-1", "avatar-2", "avatar-10"]
        );
    }

    #[test]
    fn picks_the_lowest_free_label() {
        assert_eq!(next_avatar_label(&[]), "avatar-1");
        assert_eq!(next_avatar_label(&["avatar-1".into()]), "avatar-2");
        assert_eq!(
            next_avatar_label(&["avatar-1".into(), "avatar-3".into()]),
            "avatar-2"
        );
        assert_eq!(
            next_avatar_label(&["avatar-1".into(), "avatar-2".into()]),
            "avatar-3"
        );
    }

    #[test]
    fn serializes_window_info_in_camel_case() {
        let info = AvatarWindowInfo {
            label: "avatar-1".into(),
            model_id: Some("builtin:demo".into()),
        };
        let value = serde_json::to_value(info).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "label": "avatar-1", "modelId": "builtin:demo" })
        );
    }
}
