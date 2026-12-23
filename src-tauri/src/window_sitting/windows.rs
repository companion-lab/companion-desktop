//! Windows backend: `EnumWindows` for enumeration, DWM extended frame bounds
//! for geometry (falls back to `GetWindowRect`). Coordinates are physical
//! pixels in the virtual-screen space, the same space Tauri's
//! `PhysicalPosition` uses; the follower converts to logical before seating.

use std::ffi::c_void;

use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM, POINT, RECT, TRUE};
use windows_sys::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetCursorPos, GetWindowLongW, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, GWL_EXSTYLE,
    WS_EX_TOOLWINDOW,
};

use super::{Bounds, RawTarget};

pub const BOUNDS_ARE_LOGICAL: bool = false;

pub fn supported() -> bool {
    true
}

pub fn list_targets() -> Result<Vec<RawTarget>, String> {
    let mut out: Vec<RawTarget> = Vec::new();
    unsafe {
        EnumWindows(Some(enum_proc), &mut out as *mut Vec<RawTarget> as LPARAM);
    }
    // EnumWindows walks top-level windows in z-order (topmost first).
    Ok(out)
}

pub fn target(id: &str) -> Option<RawTarget> {
    let hwnd = id.strip_prefix("win:")?.parse::<usize>().ok()? as HWND;
    unsafe {
        if hwnd.is_null() || IsWindow(hwnd) == 0 {
            return None;
        }
        describe(hwnd, false)
    }
}

unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> i32 {
    let out = &mut *(lparam as *mut Vec<RawTarget>);
    if let Some(target) = describe(hwnd, true) {
        out.push(target);
    }
    TRUE
}

/// Read one top-level window. `for_list` drops minimized windows (they cannot
/// be perched on) while target lookups keep them so following can park and
/// resume.
unsafe fn describe(hwnd: HWND, for_list: bool) -> Option<RawTarget> {
    if hwnd.is_null() || IsWindowVisible(hwnd) == 0 {
        return None;
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, &mut pid);
    if pid == 0 || pid == std::process::id() {
        return None;
    }
    let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if ex_style & WS_EX_TOOLWINDOW != 0 {
        return None;
    }
    // Cloaked windows belong to another virtual desktop or are UWP ghosts.
    let mut cloaked = 0u32;
    DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED as u32,
        &mut cloaked as *mut u32 as *mut c_void,
        std::mem::size_of::<u32>() as u32,
    );
    if cloaked != 0 {
        return None;
    }
    let title = window_title(hwnd).unwrap_or_default();
    if title.is_empty() {
        return None;
    }
    let minimized = IsIconic(hwnd) != 0;
    if for_list && minimized {
        return None;
    }
    let bounds = window_bounds(hwnd)?;
    if bounds.width < 80.0 || bounds.height < 40.0 {
        return None;
    }
    Some(RawTarget {
        id: format!("win:{}", hwnd as usize),
        app_name: process_name(pid),
        title,
        bounds,
        minimized,
    })
}

unsafe fn window_title(hwnd: HWND) -> Option<String> {
    let len = GetWindowTextLengthW(hwnd);
    if len <= 0 {
        return None;
    }
    let mut buf = vec![0u16; len as usize + 1];
    let written = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
    if written <= 0 {
        return None;
    }
    buf.truncate(written as usize);
    Some(String::from_utf16_lossy(&buf))
}

unsafe fn window_bounds(hwnd: HWND) -> Option<Bounds> {
    let mut rect: RECT = std::mem::zeroed();
    let dwm_ok = DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS as u32,
        &mut rect as *mut RECT as *mut c_void,
        std::mem::size_of::<RECT>() as u32,
    ) == 0;
    if !dwm_ok && GetWindowRect(hwnd, &mut rect) == 0 {
        return None;
    }
    Some(Bounds {
        x: rect.left as f64,
        y: rect.top as f64,
        width: (rect.right - rect.left) as f64,
        height: (rect.bottom - rect.top) as f64,
    })
}

/// Executable stem of `pid` ("Code" for "...\Code.exe"), the closest thing to
/// an app name the Win32 API gives us cheaply.
unsafe fn process_name(pid: u32) -> String {
    let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if handle.is_null() {
        return String::new();
    }
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
    CloseHandle(handle);
    if ok == 0 {
        return String::new();
    }
    let path = String::from_utf16_lossy(&buf[..len as usize]);
    path.rsplit(|c| c == '\\' || c == '/')
        .next()
        .unwrap_or(&path)
        .trim_end_matches(".exe")
        .to_string()
}

/// Global cursor position in physical pixels (matches the bounds above).
pub fn cursor_position() -> Option<(f64, f64)> {
    unsafe {
        let mut point = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut point) == 0 {
            None
        } else {
            Some((point.x as f64, point.y as f64))
        }
    }
}
