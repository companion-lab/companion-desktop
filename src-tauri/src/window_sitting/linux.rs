//! Linux backend: EWMH over Xlib (`x11-dl`, already a dependency for the
//! cursor probe). Lists managed top-level windows from `_NET_CLIENT_LIST`,
//! reads their titles/classes/state, and tracks their frame geometry.
//!
//! Wayland is unsupported on purpose: compositors do not let a client
//! enumerate or position other clients' windows, so the feature reports a
//! clear error instead of pretending.

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_uchar, c_uint, c_ulong, c_void};
use std::ptr;

use x11_dl::xlib::{Display, IsViewable, XClassHint, XWindowAttributes, Xlib};

use super::{Bounds, RawTarget};

pub const BOUNDS_ARE_LOGICAL: bool = false;

pub fn supported() -> bool {
    // X11/XWayland supports window enumeration and the global cursor; native
    // Wayland does not (compositors hide other clients' windows/positions).
    // Resolve the real backend: WAYLAND_DISPLAY is also exported under XWayland
    // (GDK_BACKEND=x11), so the old env-only test disabled this for X11 clients
    // running inside a Wayland session.
    !matches!(
        crate::linux_backend_cached_or_env(),
        crate::LinuxBackend::Wayland
    )
}

pub fn list_targets() -> Result<Vec<RawTarget>, String> {
    if !supported() {
        return Err(
            "window sitting is not supported on Wayland (compositors do not expose other apps' windows)"
                .into(),
        );
    }
    with_display(|xlib, display| unsafe { collect_targets(xlib, display) })
        .ok_or_else(|| "cannot open the X11 display".to_string())
}

pub fn target(id: &str) -> Option<RawTarget> {
    if !supported() {
        return None;
    }
    let window: c_ulong = id.strip_prefix("x11:")?.parse().ok()?;
    with_display(|xlib, display| unsafe {
        let root = (xlib.XDefaultRootWindow)(display);
        let own_pid = std::process::id() as c_ulong;
        describe(xlib, display, root, window, own_pid, false)
    })
    .flatten()
}

fn with_display<T>(f: impl FnOnce(&Xlib, *mut Display) -> T) -> Option<T> {
    let xlib = Xlib::open().ok()?;
    unsafe {
        let display = (xlib.XOpenDisplay)(ptr::null());
        if display.is_null() {
            return None;
        }
        let result = f(&xlib, display);
        (xlib.XCloseDisplay)(display);
        Some(result)
    }
}

unsafe fn collect_targets(xlib: &Xlib, display: *mut Display) -> Vec<RawTarget> {
    let root = (xlib.XDefaultRootWindow)(display);
    let Some(clients) = property_numbers(xlib, display, root, "_NET_CLIENT_LIST") else {
        return Vec::new();
    };
    let own_pid = std::process::id() as c_ulong;
    let mut out = Vec::new();
    // _NET_CLIENT_LIST is bottom-to-top; the picker wants front-to-back.
    for &client in clients.iter().rev() {
        if let Some(target) = describe(xlib, display, root, client, own_pid, true) {
            out.push(target);
        }
    }
    out
}

unsafe fn describe(
    xlib: &Xlib,
    display: *mut Display,
    root: c_ulong,
    window: c_ulong,
    own_pid: c_ulong,
    for_list: bool,
) -> Option<RawTarget> {
    let mut attributes: XWindowAttributes = std::mem::zeroed();
    if (xlib.XGetWindowAttributes)(display, window, &mut attributes) == 0 {
        return None;
    }
    let pid = property_numbers(xlib, display, window, "_NET_WM_PID")
        .and_then(|values| values.first().copied())
        .unwrap_or(0);
    if pid == own_pid {
        return None;
    }
    if for_list && attributes.map_state != IsViewable {
        return None;
    }

    let types = property_numbers(xlib, display, window, "_NET_WM_WINDOW_TYPE").unwrap_or_default();
    for window_type in types {
        let name = atom_name(xlib, display, window_type);
        if matches!(
            name.as_str(),
            "_NET_WM_WINDOW_TYPE_DESKTOP"
                | "_NET_WM_WINDOW_TYPE_DOCK"
                | "_NET_WM_WINDOW_TYPE_TOOLBAR"
                | "_NET_WM_WINDOW_TYPE_MENU"
                | "_NET_WM_WINDOW_TYPE_DROPDOWN_MENU"
                | "_NET_WM_WINDOW_TYPE_POPUP_MENU"
                | "_NET_WM_WINDOW_TYPE_TOOLTIP"
                | "_NET_WM_WINDOW_TYPE_NOTIFICATION"
                | "_NET_WM_WINDOW_TYPE_COMBO"
                | "_NET_WM_WINDOW_TYPE_DND"
                | "_NET_WM_WINDOW_TYPE_SPLASH"
        ) {
            return None;
        }
    }

    let hidden_atom = atom(xlib, display, "_NET_WM_STATE_HIDDEN");
    let hidden = property_numbers(xlib, display, window, "_NET_WM_STATE")
        .map(|states| states.contains(&hidden_atom))
        .unwrap_or(false);
    if for_list && hidden {
        return None;
    }

    let title = string_property(xlib, display, window, "_NET_WM_NAME")
        .or_else(|| fetch_name(xlib, display, window))
        .unwrap_or_default();
    if title.is_empty() {
        return None;
    }

    let bounds = window_bounds(xlib, display, root, window)?;
    if bounds.width < 80.0 || bounds.height < 40.0 {
        return None;
    }
    Some(RawTarget {
        id: format!("x11:{window}"),
        app_name: class_name(xlib, display, window).unwrap_or_default(),
        title,
        bounds,
        minimized: hidden || attributes.map_state != IsViewable,
    })
}

/// Geometry of the window manager frame around `window` (falls back to the
/// client itself when the WM does not reparent).
unsafe fn window_bounds(
    xlib: &Xlib,
    display: *mut Display,
    root: c_ulong,
    window: c_ulong,
) -> Option<Bounds> {
    let frame = toplevel_of(xlib, display, window, root);
    let mut attributes: XWindowAttributes = std::mem::zeroed();
    if (xlib.XGetWindowAttributes)(display, frame, &mut attributes) == 0 {
        return None;
    }
    let (mut root_x, mut root_y, mut child) = (0, 0, 0);
    (xlib.XTranslateCoordinates)(
        display,
        frame,
        root,
        0,
        0,
        &mut root_x,
        &mut root_y,
        &mut child,
    );
    Some(Bounds {
        x: root_x as f64,
        y: root_y as f64,
        width: attributes.width as f64,
        height: attributes.height as f64,
    })
}

unsafe fn toplevel_of(xlib: &Xlib, display: *mut Display, window: c_ulong, root: c_ulong) -> c_ulong {
    let mut current = window;
    for _ in 0..32 {
        let (mut root_return, mut parent) = (0, 0);
        let mut children: *mut c_ulong = ptr::null_mut();
        let mut count: c_uint = 0;
        if (xlib.XQueryTree)(
            display,
            current,
            &mut root_return,
            &mut parent,
            &mut children,
            &mut count,
        ) == 0
        {
            return current;
        }
        if !children.is_null() {
            (xlib.XFree)(children as *mut c_void);
        }
        if parent == root || parent == 0 {
            return current;
        }
        current = parent;
    }
    current
}

unsafe fn atom(xlib: &Xlib, display: *mut Display, name: &str) -> c_ulong {
    let Ok(c_name) = CString::new(name) else {
        return 0;
    };
    (xlib.XInternAtom)(display, c_name.as_ptr(), 0)
}

unsafe fn atom_name(xlib: &Xlib, display: *mut Display, atom: c_ulong) -> String {
    if atom == 0 {
        return String::new();
    }
    let name = (xlib.XGetAtomName)(display, atom);
    if name.is_null() {
        return String::new();
    }
    let out = CStr::from_ptr(name).to_string_lossy().into_owned();
    (xlib.XFree)(name as *mut c_void);
    out
}

/// Raw 32-bit property values (window ids, atoms, CARDINALs).
unsafe fn property_numbers(
    xlib: &Xlib,
    display: *mut Display,
    window: c_ulong,
    name: &str,
) -> Option<Vec<c_ulong>> {
    let atom = atom(xlib, display, name);
    if atom == 0 {
        return None;
    }
    let (mut actual_type, mut actual_format) = (0, 0);
    let (mut items, mut bytes_after) = (0, 0);
    let mut prop: *mut c_uchar = ptr::null_mut();
    let status = (xlib.XGetWindowProperty)(
        display,
        window,
        atom,
        0,
        1024,
        0,
        x11_dl::xlib::AnyPropertyType as c_ulong,
        &mut actual_type,
        &mut actual_format,
        &mut items,
        &mut bytes_after,
        &mut prop,
    );
    if status != 0 || prop.is_null() {
        return None;
    }
    let mut out = Vec::new();
    if actual_format == 32 {
        out.extend_from_slice(std::slice::from_raw_parts(prop as *const c_ulong, items as usize));
    }
    (xlib.XFree)(prop as *mut c_void);
    Some(out)
}

/// String property (UTF-8 `_NET_WM_NAME`, legacy `WM_NAME`).
unsafe fn string_property(
    xlib: &Xlib,
    display: *mut Display,
    window: c_ulong,
    name: &str,
) -> Option<String> {
    let atom = atom(xlib, display, name);
    if atom == 0 {
        return None;
    }
    let (mut actual_type, mut actual_format) = (0, 0);
    let (mut items, mut bytes_after) = (0, 0);
    let mut prop: *mut c_uchar = ptr::null_mut();
    let status = (xlib.XGetWindowProperty)(
        display,
        window,
        atom,
        0,
        1024,
        0,
        x11_dl::xlib::AnyPropertyType as c_ulong,
        &mut actual_type,
        &mut actual_format,
        &mut items,
        &mut bytes_after,
        &mut prop,
    );
    if status != 0 || prop.is_null() {
        return None;
    }
    let out = if actual_format == 8 {
        Some(String::from_utf8_lossy(std::slice::from_raw_parts(prop, items as usize)).into_owned())
    } else {
        None
    };
    (xlib.XFree)(prop as *mut c_void);
    out
}

unsafe fn fetch_name(xlib: &Xlib, display: *mut Display, window: c_ulong) -> Option<String> {
    let mut name: *mut c_char = ptr::null_mut();
    if (xlib.XFetchName)(display, window, &mut name) == 0 || name.is_null() {
        return None;
    }
    let out = CStr::from_ptr(name).to_string_lossy().into_owned();
    (xlib.XFree)(name as *mut c_void);
    Some(out)
}

/// Global cursor position in root-window pixels (matches the bounds above).
pub fn cursor_position() -> Option<(f64, f64)> {
    if !supported() {
        return None;
    }
    with_display(|xlib, display| unsafe {
        let root = (xlib.XDefaultRootWindow)(display);
        let (mut root_return, mut child_return) = (0, 0);
        let (mut root_x, mut root_y, mut win_x, mut win_y, mut mask) = (0, 0, 0, 0, 0);
        if (xlib.XQueryPointer)(
            display,
            root,
            &mut root_return,
            &mut child_return,
            &mut root_x,
            &mut root_y,
            &mut win_x,
            &mut win_y,
            &mut mask,
        ) != 0
        {
            Some((root_x as f64, root_y as f64))
        } else {
            None
        }
    })
    .flatten()
}

unsafe fn class_name(xlib: &Xlib, display: *mut Display, window: c_ulong) -> Option<String> {
    let mut hint: XClassHint = std::mem::zeroed();
    if (xlib.XGetClassHint)(display, window, &mut hint) == 0 {
        return None;
    }
    let class = if hint.res_class.is_null() {
        None
    } else {
        Some(CStr::from_ptr(hint.res_class).to_string_lossy().into_owned())
    };
    if !hint.res_name.is_null() {
        (xlib.XFree)(hint.res_name as *mut c_void);
    }
    if !hint.res_class.is_null() {
        (xlib.XFree)(hint.res_class as *mut c_void);
    }
    class
}
