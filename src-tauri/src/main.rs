// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Linux display-backend preference must run before GTK/tao initializes the
    // display (inside companion_lib::run). See init_linux_backend.
    init_linux_backend();

    companion_lib::run()
}

/// Prefer X11/XWayland, falling back to native Wayland.
///
/// On a Wayland session the default GTK backend is native Wayland, where a
/// compositor-driven window drag (`xdg_toplevel_move`) gives the client no
/// window-move/cursor stream — so the VRM drag-react sway (fed by
/// `tauri://move` events), the global-cursor probe and window sitting are all
/// blind while the window still drags. Under XWayland the X11 move protocol
/// (`_NET_WM_MOVERESIZE`) streams ConfigureNotify events, restoring them.
///
/// `GDK_BACKEND` is an ordered, comma-separated list: try X11 first, then
/// native Wayland when XWayland / `DISPLAY` is unavailable. An explicit
/// user/distro override is respected.
#[cfg(target_os = "linux")]
fn init_linux_backend() {
    if std::env::var_os("GDK_BACKEND").is_none() {
        std::env::set_var("GDK_BACKEND", "x11,wayland");
    }
}

/// Non-Linux: no display-backend selection.
#[cfg(not(target_os = "linux"))]
fn init_linux_backend() {}
