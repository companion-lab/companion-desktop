//! macOS backend: the Quartz window server (`CGWindowList`) for enumerating
//! foreign windows and reading their bounds.
//!
//! No permission is required for bounds or owner names. Window *titles* only
//! appear when Screen Recording is granted (macOS 10.15+); without it the
//! picker falls back to the app name plus size. Bounds are in screen points
//! (top-left origin), which is exactly Tauri's logical coordinate space on
//! macOS.

use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use core_graphics::window::{
    create_description_from_array, create_window_list, kCGNullWindowID, kCGWindowAlpha,
    kCGWindowBounds, kCGWindowIsOnscreen, kCGWindowLayer, kCGWindowListExcludeDesktopElements,
    kCGWindowListOptionIncludingWindow, kCGWindowListOptionOnScreenOnly, kCGWindowName,
    kCGWindowNumber, kCGWindowOwnerName, kCGWindowOwnerPID,
};

use super::{Bounds, RawTarget};

pub const BOUNDS_ARE_LOGICAL: bool = true;

pub fn supported() -> bool {
    true
}

/// Owner names that are window-server furniture rather than user windows.
const BLOCKED_APPS: &[&str] = &[
    "Window Server",
    "Dock",
    "Control Center",
    "Notification Center",
    "SystemUIServer",
    "Spotlight",
    "loginwindow",
    "Wallpaper",
];

pub fn list_targets() -> Result<Vec<RawTarget>, String> {
    let ids = create_window_list(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    )
    .ok_or("CGWindowList is unavailable")?;
    let descriptions =
        create_description_from_array(ids).ok_or("CGWindowList returned no descriptions")?;
    let own_pid = std::process::id() as i64;
    let mut out = Vec::new();
    for dict in descriptions.iter() {
        if let Some(target) = parse(&dict, own_pid, true) {
            out.push(target);
        }
    }
    Ok(out)
}

pub fn target(id: &str) -> Option<RawTarget> {
    let window_id: u32 = id.strip_prefix("mac:")?.parse().ok()?;
    let ids = create_window_list(kCGWindowListOptionIncludingWindow, window_id)?;
    let descriptions = create_description_from_array(ids)?;
    let own_pid = std::process::id() as i64;
    // IncludingWindow alone also returns off-screen (minimized) windows, which
    // is how following knows to park instead of detaching.
    descriptions
        .iter()
        .next()
        .and_then(|dict| parse(&dict, own_pid, false))
}

fn parse(
    dict: &CFDictionary<CFString, CFType>,
    own_pid: i64,
    on_screen_only: bool,
) -> Option<RawTarget> {
    let id = unsafe { integer(dict, kCGWindowNumber) }?;
    if id <= 0 {
        return None;
    }
    if unsafe { integer(dict, kCGWindowOwnerPID) }.unwrap_or(0) == own_pid {
        return None;
    }
    // Layer 0 is the normal application layer; the menu bar, Dock, floating
    // panels and system HUDs live above it.
    if unsafe { integer(dict, kCGWindowLayer) }.unwrap_or(-1) != 0 {
        return None;
    }
    if unsafe { number(dict, kCGWindowAlpha) }.unwrap_or(1.0) <= 0.0 {
        return None;
    }
    let app_name = unsafe { string(dict, kCGWindowOwnerName) }.unwrap_or_default();
    if app_name.is_empty() || BLOCKED_APPS.contains(&app_name.as_str()) {
        return None;
    }
    let title = unsafe { string(dict, kCGWindowName) }.unwrap_or_default();
    let bounds = bounds(dict)?;
    if bounds.width < 80.0 || bounds.height < 40.0 {
        return None;
    }
    let on_screen = unsafe { boolean(dict, kCGWindowIsOnscreen) }.unwrap_or(true);
    if on_screen_only && !on_screen {
        return None;
    }
    Some(RawTarget {
        id: format!("mac:{id}"),
        app_name,
        title,
        bounds,
        minimized: !on_screen,
    })
}

fn key(raw: CFStringRef) -> CFString {
    // The kCGWindow* keys are immortal framework constants.
    unsafe { CFString::wrap_under_get_rule(raw) }
}

fn number(dict: &CFDictionary<CFString, CFType>, raw_key: CFStringRef) -> Option<f64> {
    dict.find(&key(raw_key))
        .and_then(|value| value.downcast::<CFNumber>())
        .and_then(|number| number.to_f64())
}

fn integer(dict: &CFDictionary<CFString, CFType>, raw_key: CFStringRef) -> Option<i64> {
    dict.find(&key(raw_key))
        .and_then(|value| value.downcast::<CFNumber>())
        .and_then(|number| number.to_i64())
}

fn string(dict: &CFDictionary<CFString, CFType>, raw_key: CFStringRef) -> Option<String> {
    dict.find(&key(raw_key))
        .and_then(|value| value.downcast::<CFString>())
        .map(|value| value.to_string())
}

fn boolean(dict: &CFDictionary<CFString, CFType>, raw_key: CFStringRef) -> Option<bool> {
    dict.find(&key(raw_key))
        .and_then(|value| value.downcast::<CFBoolean>())
        .map(|value| value.into())
}

/// `kCGWindowBounds` is itself a dictionary of X/Y/Width/Height numbers.
fn bounds(dict: &CFDictionary<CFString, CFType>) -> Option<Bounds> {
    let value = dict.find(&unsafe { key(kCGWindowBounds) })?;
    let ptr = value.as_concrete_TypeRef();
    let bounds: CFDictionary<CFString, CFNumber> =
        unsafe { TCFType::wrap_under_get_rule(ptr as CFDictionaryRef) };
    let get = |name: &str| {
        bounds
            .find(&CFString::new(name))
            .and_then(|number| number.to_f64())
            .unwrap_or(0.0)
    };
    Some(Bounds {
        x: get("X"),
        y: get("Y"),
        width: get("Width"),
        height: get("Height"),
    })
}

/// Global cursor position in points, top-left origin (the same space as
/// `CGWindowList` bounds and Tauri's logical positions).
pub fn cursor_position() -> Option<(f64, f64)> {
    use core_graphics::display::CGDisplay;
    use objc2::msg_send;
    use objc2_foundation::NSPoint;
    unsafe {
        // NSEvent::mouseLocation is Cocoa coordinates: bottom-left origin of
        // the main screen.
        let mouse: NSPoint = msg_send![objc2::class!(NSEvent), mouseLocation];
        let main_screen = CGDisplay::main().bounds();
        Some((mouse.x, main_screen.size.height - mouse.y))
    }
}
