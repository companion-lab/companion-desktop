#![allow(unexpected_cfgs)]

mod avatar_windows;
mod click_through;
#[cfg(target_os = "macos")]
mod dock_menu;
mod logs;
mod plugin_host;
mod updater;
#[cfg(not(target_os = "macos"))]
mod tray_menu;
mod web_bridge;
mod window_sitting;

use tauri::{Emitter, Manager, WindowEvent};
use tauri_plugin_autostart::ManagerExt;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    // Linux: the desktop-file actions (deb/companion.desktop) and a plain
    // re-launch start a second process; forward its argv to the running
    // instance instead of showing a second pet. Must be the first plugin
    // registered, so it sits ahead of the .plugin() calls below.
    #[cfg(target_os = "linux")]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        let _ = argv;
        // Settings is the app's entry window now: both a `--settings` action
        // and a plain re-launch reveal it. Additional avatar windows are
        // spawned from Settings; the default one is created during setup.
        if let Err(e) = show_settings(app) {
            eprintln!("[main] single-instance: open settings failed: {e}");
        }
    }));

    builder
        .plugin(tauri_plugin_http::init())
        // Global shortcuts are registered from plugin frontends (e.g. the stt
        // plugin's mic toggle) through the JS API — the host only provides the
        // plugin and the capability permissions, no fixed handler.
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Update flow: opens the downloaded installer / release page with the
        // OS handler. Called from updater's Rust commands only, so no
        // capability permissions are needed for it.
        .plugin(tauri_plugin_opener::init())
        // Launch-at-login login item. The plugin's own JS commands are unused
        // (the autostart_* wrappers below are app commands), so no ACL entries
        // or JS plugin package are needed. LaunchAgent is the non-sandboxed
        // macOS mechanism; the same call drives the Windows startup entry and
        // the Linux autostart .desktop file.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(|app| {
            // Settings is the app's entry window (declared in tauri.conf.json
            // as the only config window). Show it before any plugin work so
            // first visibility doesn't wait on plugin dylib loading.
            if let Some(win) = app.get_webview_window("settings") {
                let _ = win.show();
                let _ = win.set_focus();
            }

            // Dock icon right-click menu: a "Settings" entry above AppKit's
            // system items, opening the settings window.
            #[cfg(target_os = "macos")]
            dock_menu::install(app.handle());

            // Windows/Linux: the pet window skips the taskbar, so the tray
            // icon is the app's right-clickable icon (macOS uses the Dock
            // menu instead). Its items share the handlers below.
            #[cfg(not(target_os = "macos"))]
            if let Err(e) = tray_menu::install(app) {
                eprintln!("[main] tray menu failed: {e}");
            }

            // Linux: launched with `--settings` from the desktop-file Settings
            // action while the app was closed (a second launch forwards the
            // argv to the single-instance callback above instead).
            #[cfg(target_os = "linux")]
            if std::env::args().skip(1).any(|arg| arg == "--settings") {
                if let Err(e) = show_settings(app.handle()) {
                    eprintln!("[main] argv: open settings failed: {e}");
                }
            }

            // Shared handler for the tray menu items (inert on macOS, where
            // no tauri menu exists — the Dock menu uses its own selector).
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "settings" => {
                    if let Err(e) = show_settings(app) {
                        eprintln!("[main] tray: open settings failed: {e}");
                    }
                }
                "show" => {
                    if let Err(e) = show_settings(app) {
                        eprintln!("[main] tray: show settings failed: {e}");
                    }
                    show_all_avatar_windows(app);
                }
                "quit" => quit_fully(app),
                _ => {}
            });

            // Dynamic VRM avatar windows. One default window opens with the
            // app; Settings can spawn and close additional windows.
            app.manage(avatar_windows::AvatarWindowState::default());
            avatar_windows::spawn_default_avatar_windows(app.handle());
            // Discover and load plugin packages (app data + dev plugins dir)
            app.manage(plugin_host::init_state(app.handle()));
            // Window sitting: native tracking of another app's window so the
            // avatar can perch on it and follow its moves (see window_sitting).
            app.manage(window_sitting::WindowSittingState::default());

            // Web bridge: serve the frontend at /app and expose the backend
            // to browsers while this process hosts it (COMPANION_WEB=0 to
            // disable; COMPANION_WEB_LAN=1 for 0.0.0.0 + access token).
            web_bridge::start(app.handle().clone());

            // Native keep-alive tick: WebKit freezes DOM timers on hidden or
            // occluded pages, so in-page idle defenses (audio session
            // keep-alive, watchdogs) silently stop running exactly when the
            // app sits idle — the "TTS renders but stays silent until
            // restart" wedge. This tick comes from native timers, which are
            // never throttled, and wakes every webview; plugins opt in by
            // listening for the event (e.g. the sakura voice plugin restarts
            // its audio session against the current output device).
            let tick_handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(15));
                if let Err(e) = tick_handle.emit("companion:host-tick", ()) {
                    eprintln!("[main] host-tick emit failed: {e}");
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Closing Settings hides it instead of quitting: the app (and any
            // VRM avatar windows) keeps running. Reopen it from the Dock/tray,
            // the avatar context menu, or by relaunching the app.
            WindowEvent::CloseRequested { api, .. } if window.label() == "settings" => {
                api.prevent_close();
                let _ = window.hide();
            }
            // Avatar windows are dynamic: drop their model state and tell the
            // Settings window to refresh its list. Other avatar windows stay
            // alive independently.
            WindowEvent::Destroyed if avatar_windows::is_avatar_label(window.label()) => {
                avatar_windows::on_avatar_destroyed(window.app_handle(), window.label());
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            open_settings,
            restart_app,
            quit_app,
            open_devtools,
            avatar_windows::avatar_window_spawn,
            avatar_windows::avatar_window_list,
            avatar_windows::avatar_window_close,
            avatar_windows::avatar_window_focus,
            avatar_windows::avatar_window_set_model,
            avatar_windows::avatar_window_get_model,
            logs::log_push,
            logs::log_recent,
            logs::log_clear,
            updater::check_for_update,
            updater::download_update,
            updater::open_update_installer,
            updater::open_url,
            secret_set,
            secret_get,
            secret_delete,
            plugin_host::commands::plugin_list,
            plugin_host::commands::plugin_call,
            plugin_host::commands::plugin_list_tools,
            plugin_host::commands::plugin_capability_call,
            plugin_host::commands::plugin_capability_list,
            plugin_host::commands::plugin_set_enabled,
            plugin_host::commands::plugin_list_disabled_tools,
            plugin_host::commands::plugin_set_tool_disabled,
            plugin_host::commands::plugin_read_frontend,
            plugin_host::commands::plugin_storage_get,
            plugin_host::commands::plugin_storage_set,
            plugin_host::commands::plugin_import_archive,
            plugin_host::commands::plugin_delete,
            plugin_host::commands::plugin_restore_bundled,
            plugin_host::update::plugin_check_updates,
            plugin_host::update::plugin_update,
            cursor_window_local,
            cursor_global,
            window_set_follow_spaces,
            window_sitting::window_sit_list,
            window_sitting::window_sit_attach,
            window_sitting::window_sit_detach,
            window_sitting::window_sit_status,
            window_sitting::window_sit_report_seat,
            window_sitting::window_sit_set_offset,
            window_sitting::window_sit_set_paused,
            window_sitting::window_sit_stick,
            autostart_is_enabled,
            autostart_enable,
            autostart_disable,
            web_bridge::web_status,
            web_bridge::web_set_enabled,
            web_bridge::web_set_lan,
            web_bridge::web_set_password,
            web_bridge::web_set_port,
            click_through::windowing_backend,
            click_through::set_click_through_exclusions,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            tauri::RunEvent::Exit => {
                app.state::<plugin_host::PluginHostState>().shutdown_backends();
            }
            // macOS: clicking the Dock icon when no window is visible brings
            // the Settings hub back.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                if let Err(e) = show_settings(app) {
                    eprintln!("[main] reopen: show settings failed: {e}");
                }
            }
            _ => {}
        });
}

#[tauri::command(rename_all = "snake_case")]
fn open_settings(app: tauri::AppHandle) -> Result<(), String> {
    show_settings(&app)
}

/// Reveal the Settings hub window (creating it if it somehow got destroyed).
/// Shared by the `open_settings` command, the Dock menu item and the tray.
fn show_settings(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("settings") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(());
    }
    build_settings_window(app, true)
}

/// Create the Settings webview. It is normally declared in tauri.conf.json
/// and already exists; this is the recovery path if it was destroyed.
fn build_settings_window(app: &tauri::AppHandle, visible: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("settings") {
        if visible {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
        return Ok(());
    }

    // WebviewUrl::App resolves per runtime mode — the dev server under
    // `tauri dev` (custom-protocol feature off), the embedded frontendDist in
    // built bundles (feature on). A manual dev_url check here would send
    // every bundled debug build to the not-running dev server: a blank
    // window.
    tauri::WebviewWindowBuilder::new(
        app,
        "settings",
        tauri::WebviewUrl::App("settings.html".into()),
    )
    .title("Settings")
    .inner_size(780.0, 580.0)
    .min_inner_size(640.0, 480.0)
    .resizable(true)
    .decorations(true)
    .visible(visible)
    .build()
    .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
fn restart_app(app: tauri::AppHandle) {
    app.request_restart();
}

/// Quit for real: closes every window, including the parked/visible settings
/// window (closing the main window alone intentionally leaves the app alive
/// when settings is open).
#[tauri::command(rename_all = "snake_case")]
fn quit_app(app: tauri::AppHandle) {
    quit_fully(&app);
}

/// Quit for real: exits the app and all of its windows (Settings, every VRM
/// avatar window). Shared by the `quit_app` command, the tray menu's Quit
/// item, and the avatar context menu's Quit item.
fn quit_fully(app: &tauri::AppHandle) {
    // Exit off the IPC dispatch thread. Calling app.exit() synchronously here
    // queues an exit request the macOS event loop never processes (commands
    // run inside the webview's scheme-handler dispatch, and the run loop
    // doesn't get back to queued runtime messages in that state), leaving the
    // app alive with every window — including settings — still on screen.
    // A short delay also lets the IPC response land before the process dies.
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(100));
        app.exit(0);
    });
}

/// Reveal every open avatar window (tray "Show" on Windows/Linux, where the
/// overlay windows skip the taskbar).
fn show_all_avatar_windows(app: &tauri::AppHandle) {
    for label in avatar_windows::avatar_labels(app) {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.unminimize();
            let _ = win.show();
        }
    }
    if let Some(win) = avatar_windows::primary_avatar_window(app) {
        let _ = win.set_focus();
    }
}

#[tauri::command(rename_all = "snake_case")]
fn open_devtools(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(debug_assertions)]
    {
        window.open_devtools();
        Ok(())
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = window;
        Err("DevTools are only available in debug builds".into())
    }
}

const KEYRING_SERVICE: &str = "dev.fl.companion";
const KEYRING_ACCOUNT: &str = "api-key";

fn keyring_entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, account).map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "snake_case")]
fn secret_set(value: String, name: Option<String>) -> Result<(), String> {
    if value.is_empty() {
        return secret_delete(name);
    }
    let account = name.as_deref().unwrap_or(KEYRING_ACCOUNT);
    let entry = keyring_entry(account)?;
    entry.set_password(&value).map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "snake_case")]
fn secret_get(name: Option<String>) -> Result<Option<String>, String> {
    let account = name.as_deref().unwrap_or(KEYRING_ACCOUNT);
    let entry = keyring_entry(account)?;
    match entry.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(rename_all = "snake_case")]
fn secret_delete(name: Option<String>) -> Result<(), String> {
    let account = name.as_deref().unwrap_or(KEYRING_ACCOUNT);
    let entry = keyring_entry(account)?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn make_transparent(win: &tauri::WebviewWindow) {
    use objc2::msg_send;
    use objc2::runtime::AnyClass;
    use objc2::runtime::AnyObject;
    unsafe {
        let ns_view = win.ns_view().expect("ns_view") as *mut AnyObject;
        let ns_color_class = AnyClass::get(c"NSColor").expect("NSColor");
        let clear: *mut AnyObject = msg_send![ns_color_class, clearColor];
        let _: () = msg_send![ns_view, setBackgroundColor: clear];
        let _: () = msg_send![ns_view, setOpaque: false];
    }
}

/// Remove the 1px DWM hairline border and corner frame around the transparent
/// frameless pet overlay on Windows. Paired with `"shadow": false` in
/// `tauri.conf.json` (which disables tao's `MARKER_UNDECORATED_SHADOW` insets),
/// `DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE` suppresses Windows 11's 1px outline
/// even across `tao`'s `SetWindowLongW` style updates during click-through
/// toggling; Windows 10 ignores the Win11-only attributes harmlessly.
#[cfg(target_os = "windows")]
pub(crate) fn configure_transparent_window(win: &tauri::WebviewWindow) {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    let Ok(handle) = win.window_handle() else {
        return;
    };
    let RawWindowHandle::Win32(h) = handle.as_raw() else {
        return;
    };
    let hwnd = h.hwnd.get() as *mut std::ffi::c_void;

    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_DONOTROUND: u32 = 1;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut std::ffi::c_void,
            dw_attribute: u32,
            pv_attribute: *const std::ffi::c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    unsafe {
        let corner = DWMWCP_DONOTROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner as *const u32 as *const std::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
        let color = DWMWA_COLOR_NONE;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &color as *const u32 as *const std::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
    }
}

/// Desktop-pet behavior: the overlay follows every Space (and coexists with
/// fullscreen apps) instead of being stranded on the Space it spawned on —
/// an avatar stuck behind a fullscreen window stops painting entirely
/// (WebKit suspends rendering for occluded windows), which also starves its
/// animation and IPC loops. Toggleable at runtime via
/// `window_set_follow_spaces` (Settings > General) and from the plugin API.
#[cfg(target_os = "macos")]
pub(crate) fn set_join_all_spaces(win: &tauri::WebviewWindow, join: bool) {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::NSWindowCollectionBehavior;
    unsafe {
        let ns_window = win.ns_window().expect("ns_window") as *mut AnyObject;
        let before: usize = msg_send![ns_window, collectionBehavior];
        let flags = NSWindowCollectionBehavior::CanJoinAllSpaces.bits()
            | NSWindowCollectionBehavior::FullScreenAuxiliary.bits();
        let behavior = if join { before | flags } else { before & !flags };
        let _: () = msg_send![ns_window, setCollectionBehavior: behavior];
        let after: usize = msg_send![ns_window, collectionBehavior];
        if after != before {
            println!("[main] collectionBehavior {before:#b} -> {after:#b}");
        }
    }
}

/// Toggle the macOS "follow every Space / fullscreen" behavior of the main
/// window at runtime. No-op on other platforms (the pref is still accepted so
/// callers don't need platform branches). Shared by the `window_set_follow_spaces`
/// command and the plugin capability bridge (`ctx.window().set_follow_spaces`).
pub(crate) fn set_main_follow_spaces(
    app: &tauri::AppHandle,
    join: bool,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        for label in avatar_windows::avatar_labels(app) {
            if let Some(win) = app.get_webview_window(&label) {
                set_join_all_spaces(&win, join);
            }
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, join);
        Ok(())
    }
}

#[tauri::command(rename_all = "snake_case")]
fn window_set_follow_spaces(app: tauri::AppHandle, join: bool) -> Result<(), String> {
    set_main_follow_spaces(&app, join)
}

// ----- Launch at login -----------------------------------------------------
// The login item itself (macOS LaunchAgent plist, Windows startup entry,
// Linux autostart .desktop) is the persistence; the OS — not a local config
// file — is the source of truth, so the frontend re-reads is_enabled on mount
// and after each toggle. Thin app-command wrappers around the
// tauri-plugin-autostart manager (like open_url over the opener plugin), so no
// plugin ACL entries or JS package are required.

#[tauri::command(rename_all = "snake_case")]
fn autostart_is_enabled(app: tauri::AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "snake_case")]
fn autostart_enable(app: tauri::AppHandle) -> Result<(), String> {
    app.autolaunch().enable().map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "snake_case")]
fn autostart_disable(app: tauri::AppHandle) -> Result<(), String> {
    app.autolaunch().disable().map_err(|e| e.to_string())
}

/// Shared probe behind both cursor commands: the cursor position in
/// window-relative CSS coordinates (top-left origin) plus the window's CSS
/// size. (x, y) is NOT clamped to the window — it may be negative or beyond
/// the size when the cursor is outside it, even on another display. None
/// means no reading is available: probe failure or an unsupported
/// platform/session (Wayland).
#[allow(clippy::too_many_lines)]
// ── Linux display-backend detection ─────────────────────────────────────────
// WAYLAND_DISPLAY is not a reliable "native Wayland client" test: under
// GDK_BACKEND=x11 (XWayland) a Wayland session still exports it even though the
// app's own toplevel is an X11 window. Resolve the real backend from the window
// handle so the cursor probe, click-through and window sitting take the X11 vs
// native-Wayland path that matches the running GDK backend.

/// The main window's display backend on Linux.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LinuxBackend {
    /// Xlib/Xcb toplevel: a plain X11 session or XWayland. Global cursor,
    /// window enumeration and set_ignore_cursor_events all work.
    X11,
    /// Native Wayland surface: no global position/cursor; the input region is
    /// driven through the GTK/cairo exclusion flow instead.
    Wayland,
    /// Window/handle not resolvable yet (before the toplevel is realized).
    Unknown,
}

/// Cached definitive backend for parameterless callers (window_sitting).
/// 0 = unresolved, 1 = X11, 2 = Wayland.
#[cfg(target_os = "linux")]
static LINUX_BACKEND_CACHE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// Resolve the main window's real backend from its raw window handle and cache
/// a definitive X11/Wayland answer. Unknown (window missing or not yet
/// realized) is returned without caching; callers fall back to the env proxy.
#[cfg(target_os = "linux")]
pub(crate) fn linux_main_backend(app: &tauri::AppHandle) -> LinuxBackend {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    let backend = if let Some(win) = avatar_windows::avatar_labels(app)
        .first()
        .and_then(|label| app.get_webview_window(label))
    {
        match win.window_handle() {
            Ok(handle) => match handle.as_raw() {
                RawWindowHandle::Xlib(_) | RawWindowHandle::Xcb(_) => LinuxBackend::X11,
                RawWindowHandle::Wayland(_) => LinuxBackend::Wayland,
                _ => LinuxBackend::Unknown,
            },
            Err(_) => LinuxBackend::Unknown,
        }
    } else {
        LinuxBackend::Unknown
    };

    if matches!(backend, LinuxBackend::X11 | LinuxBackend::Wayland) {
        let code = match backend {
            LinuxBackend::X11 => 1,
            LinuxBackend::Wayland => 2,
            _ => 0,
        };
        LINUX_BACKEND_CACHE.store(code, std::sync::atomic::Ordering::Relaxed);
    }
    backend
}

/// Parameterless backend for call sites without an AppHandle
/// (window_sitting/linux.rs). Reads the cached handle resolution, falling back
/// to the historical WAYLAND_DISPLAY env heuristic before any handle resolved.
#[cfg(target_os = "linux")]
pub(crate) fn linux_backend_cached_or_env() -> LinuxBackend {
    match LINUX_BACKEND_CACHE.load(std::sync::atomic::Ordering::Relaxed) {
        1 => LinuxBackend::X11,
        2 => LinuxBackend::Wayland,
        _ => {
            if std::env::var_os("WAYLAND_DISPLAY").is_some() {
                LinuxBackend::Wayland
            } else {
                LinuxBackend::X11
            }
        }
    }
}

fn cursor_css_unclamped(win: &tauri::WebviewWindow) -> Option<(f64, f64, f64, f64)> {
    #[cfg(target_os = "macos")]
    {
        use objc2::msg_send;
        use objc2_foundation::{NSPoint, NSRect};

        unsafe {
            let ns_window = win.ns_window().ok()? as *mut objc2::runtime::AnyObject;
            let frame: NSRect = msg_send![ns_window, frame];
            let mouse: NSPoint = msg_send![objc2::class!(NSEvent), mouseLocation];

            // Window-relative top-left CSS coordinates (points == CSS px on
            // macOS). Cocoa: bottom-left origin.
            let local_x = mouse.x - frame.origin.x;
            let local_y = (frame.origin.y + frame.size.height) - mouse.y;
            Some((local_x, local_y, frame.size.width, frame.size.height))
        }
    }
    #[cfg(target_os = "windows")]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};

        #[repr(C)]
        struct WinPoint {
            x: i32,
            y: i32,
        }
        #[repr(C)]
        struct WinRect {
            left: i32,
            top: i32,
            right: i32,
            bottom: i32,
        }
        #[link(name = "user32")]
        extern "system" {
            fn GetCursorPos(lp_point: *mut WinPoint) -> i32;
            fn GetWindowRect(hwnd: *mut std::ffi::c_void, lp_rect: *mut WinRect) -> i32;
        }

        let hwnd = match win.window_handle().ok()?.as_raw() {
            RawWindowHandle::Win32(h) => h.hwnd.get() as *mut std::ffi::c_void,
            _ => return None,
        };
        unsafe {
            let mut cursor = WinPoint { x: 0, y: 0 };
            let mut rect = WinRect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            if GetCursorPos(&mut cursor) == 0 || GetWindowRect(hwnd, &mut rect) == 0 {
                return None;
            }
            // Tauri is per-monitor DPI aware (tao opts in at startup), so
            // GetCursorPos/GetWindowRect report physical pixels; CSS px is
            // physical / scale. For the undecorated window the client area is
            // the whole window rect and the webview fills it, so the rect's
            // top-left is CSS (0, 0).
            let scale = win.scale_factor().ok()?;
            if scale <= 0.0 {
                return None;
            }
            Some((
                (cursor.x - rect.left) as f64 / scale,
                (cursor.y - rect.top) as f64 / scale,
                (rect.right - rect.left) as f64 / scale,
                (rect.bottom - rect.top) as f64 / scale,
            ))
        }
    }
    #[cfg(target_os = "linux")]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        use std::os::raw::c_ulong;

        // Probe off the window's REAL backend, not WAYLAND_DISPLAY. Under
        // GDK_BACKEND=x11 (XWayland) a Wayland session still exports that
        // variable even though this toplevel is an X11 window; the X11 root
        // cursor query below then tracks the pointer (including during a
        // native drag). Only a genuine Wayland surface — or a handle with no
        // X11 xid — is unprobeable: wl_pointer is per-surface and an XWayland
        // X11 cursor goes stale over native Wayland windows, so report None
        // rather than coordinates frozen at a stale point.
        //
        // XID of the GTK toplevel: it is the webview's client area, its origin
        // maps to CSS (0, 0). GTK on X11 yields an Xlib window; Xcb as an
        // equally valid fallback.
        let xid = match win.window_handle().ok()?.as_raw() {
            RawWindowHandle::Xlib(h) => h.window,
            RawWindowHandle::Xcb(h) => h.window.get() as c_ulong,
            // Native Wayland surface, or any non-X11/non_exhaustive handle.
            _ => return None,
        };

        // x11-dl dlopens libX11 at runtime, so a session without it (or
        // without the client library) just reports None.
        let xlib = match x11_dl::xlib::Xlib::open() {
            Ok(xlib) => xlib,
            Err(_) => return None,
        };
        unsafe {
            let display = (xlib.XOpenDisplay)(std::ptr::null_mut());
            if display.is_null() {
                return None;
            }

            // The default screen's root spans every monitor (RandR), so root
            // coordinates are global across displays — the same notion of
            // "global" the other platforms read.
            let root = (xlib.XDefaultRootWindow)(display);
            let mut cursor_root = (0i32, 0i32);
            let mut win_local = (0i32, 0i32);
            let mut root_return: c_ulong = 0;
            let mut child_return: c_ulong = 0;
            let mut mask = 0u32;
            let on_screen = (xlib.XQueryPointer)(
                display,
                root,
                &mut root_return,
                &mut child_return,
                &mut cursor_root.0,
                &mut cursor_root.1,
                &mut win_local.0,
                &mut win_local.1,
                &mut mask,
            ) != 0;
            let mut win_origin = (0i32, 0i32);
            let mut dest_child: c_ulong = 0;
            (xlib.XTranslateCoordinates)(
                display,
                xid,
                root,
                0,
                0,
                &mut win_origin.0,
                &mut win_origin.1,
                &mut dest_child,
            );
            let mut attrs = std::mem::zeroed::<x11_dl::xlib::XWindowAttributes>();
            let sized = (xlib.XGetWindowAttributes)(display, xid, &mut attrs) != 0;
            (xlib.XCloseDisplay)(display);
            if !on_screen || !sized {
                return None;
            }

            // X pixels are physical; CSS px is physical / scale (also covers
            // the integer GDK scale typical on X11; anything else is rare and
            // GTK itself is no better there).
            let scale = win.scale_factor().ok()?;
            if scale <= 0.0 {
                return None;
            }
            Some((
                (cursor_root.0 - win_origin.0) as f64 / scale,
                (cursor_root.1 - win_origin.1) as f64 / scale,
                attrs.width as f64 / scale,
                attrs.height as f64 / scale,
            ))
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = win;
        None
    }
}

/// Returns the cursor position in window-local CSS coordinates, or None if the
/// cursor is outside the window. Computed entirely in Rust using the window's
/// native frame, avoiding Tauri's (buggy on secondary monitors) coordinate
/// conversion between outerPosition() and cursorPosition(). Shares the probe
/// with cursor_global; only the None-outside contract is kept here for the
/// click-through check.
pub(crate) fn cursor_window_local_for(
    win: &tauri::WebviewWindow,
) -> Option<(f64, f64, f64, f64)> {
    let (x, y, w, h) = cursor_css_unclamped(win)?;
    if x >= 0.0 && y >= 0.0 && x < w && y < h {
        Some((x, y, w, h))
    } else {
        None
    }
}

/// Like cursor_window_local, but the coordinates are NOT clamped to the
/// window: (x, y) is relative to the window's top-left and may be negative or
/// beyond the window size when the cursor is outside it (e.g. on another
/// display). Callers that need to distinguish "outside the window" must check
/// the bounds themselves — cursor_window_local keeps its None-outside contract
/// for the click-through probe.
pub(crate) fn cursor_global_for(win: &tauri::WebviewWindow) -> Option<(f64, f64, f64, f64)> {
    cursor_css_unclamped(win)
}

#[tauri::command]
fn cursor_window_local(window: tauri::WebviewWindow) -> Option<(f64, f64, f64, f64)> {
    cursor_window_local_for(&window)
}

#[tauri::command]
fn cursor_global(window: tauri::WebviewWindow) -> Option<(f64, f64, f64, f64)> {
    cursor_global_for(&window)
}
