//! Dynamic-library plugin backend loading.
//!
//! Each backend is a `cdylib` exporting the C ABI from
//! `companion-plugin-sdk` (`export_plugin!`). The host resolves the symbol
//! set once, checks the ABI version, then routes calls through the vtable.
//! Backends are never unloaded once loaded (safe: `dlclose` on Rust dylibs
//! is leaky); a disabled backend is simply never called again.

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use companion_plugin_sdk::{HostBridge, RawBuffer, ABI_VERSION};
use libloading::Library;
use serde_json::Value;
use tauri::Manager;

use super::bridge;

type AbiFn = extern "C" fn() -> u32;
type CreateFn = extern "C" fn(bridge: HostBridge) -> *mut c_void;
type HandleFn = extern "C" fn(
    instance: *mut c_void,
    method: *const u8,
    method_len: usize,
    payload: *const u8,
    payload_len: usize,
) -> RawBuffer;
type ToolsFn = extern "C" fn(instance: *mut c_void) -> RawBuffer;
type DestroyFn = extern "C" fn(instance: *mut c_void);
type FreeFn = extern "C" fn(buffer: RawBuffer);

/// Raw instance pointer wrapper: calls are serialized behind the host's
/// `Mutex`, so the pointer is only ever dereferenced by one thread at a time.
#[derive(Clone, Copy)]
struct InstancePtr(*mut c_void);
unsafe impl Send for InstancePtr {}
unsafe impl Sync for InstancePtr {}

/// A loaded plugin backend: the library (kept alive), its resolved vtable,
/// the live instance, and the host bridge (kept alive).
pub struct BackendInstance {
    _lib: Library,
    /// Sidecar shared libraries staged + pre-loaded from the package (kept
    /// alive alongside the backend: on Windows the backend's import table
    /// resolves against these modules).
    _sidecars: Vec<Library>,
    vtable: VTable,
    instance: Option<InstancePtr>,
    _bridge: Option<super::bridge::BridgeHandle>,
}

struct VTable {
    handle: HandleFn,
    tools: ToolsFn,
    destroy: DestroyFn,
    free_buffer: FreeFn,
}

impl Drop for BackendInstance {
    fn drop(&mut self) {
        // Called at process teardown (backends are never unloaded while the
        // app runs). Giving shutdown a chance is best-effort.
        self.shutdown();
    }
}

/// Platform library names a package might carry for `plugin_id`, most
/// specific first. Plugin ids use hyphens (`desktop-control`) while Cargo
/// crate/lib names use underscores (`libdesktop_control_backend.so`), so both
/// spellings are tried.
fn candidate_names(plugin_id: &str) -> Vec<String> {
    let ext = std::env::consts::DLL_EXTENSION;
    let prefix = std::env::consts::DLL_PREFIX;
    let ids = [plugin_id.to_string(), plugin_id.replace('-', "_")];
    let mut candidates = Vec::new();
    let mut push = |name: String| {
        if !candidates.contains(&name) {
            candidates.push(name);
        }
    };
    // Platform-default names.
    for id in &ids {
        push(format!("{prefix}{id}_backend.{ext}"));
        push(format!("{id}_backend.{ext}"));
    }
    // Cross-platform fallbacks (in case a manifest ships a macOS name on
    // Windows/Linux or vice versa).
    for id in &ids {
        for (p, e) in [("lib", "dylib"), ("lib", "so"), ("", "dll")] {
            push(format!("{p}{id}_backend.{e}"));
        }
    }
    candidates
}

/// Strip Windows extended-length verbatim prefixes (`\\?\C:\...` -> `C:\...`,
/// `\\?\UNC\server\share` -> `\\server\share`) that `Path::canonicalize()`
/// returns on Windows. Passing plain Win32 paths avoids `LoadLibraryExW`
/// disabling path normalization and avoids security/AV hooks that reject
/// verbatim prefixes.
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\").or_else(|| s.strip_prefix(r"\\?\unc\")) {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return PathBuf::from(rest);
        }
    }
    path
}

/// Resolve the library file to load. Prefers the manifest's named path; if it
/// doesn't exist, tries platform-appropriate names derived from `plugin_id`.
/// This keeps manifests portable across macOS/Linux/Windows.
fn resolve_library_path(primary: &Path, plugin_id: &str) -> Result<PathBuf, String> {
    if primary.exists() {
        return primary
            .canonicalize()
            .map(strip_verbatim_prefix)
            .map_err(|e| format!("canonicalize: {e}"));
    }
    let dir = primary.parent().unwrap_or_else(|| Path::new("."));
    let mut tried = vec![primary.display().to_string()];
    for c in candidate_names(plugin_id) {
        let p = dir.join(&c);
        if p.exists() {
            return p
                .canonicalize()
                .map(strip_verbatim_prefix)
                .map_err(|e| format!("canonicalize: {e}"));
        }
        tried.push(p.display().to_string());
    }
    // Last resort: any backend library for this platform in the package.
    // Covers artifacts whose crate name can't be derived from the id and
    // versioned Linux sonames (`libfoo.so.1`).
    let ext = std::env::consts::DLL_EXTENSION;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let platform_match = if ext == "so" {
                name.contains(".so")
            } else {
                name.ends_with(&format!(".{ext}"))
            };
            if platform_match && name.contains("_backend") {
                return entry
                    .path()
                    .canonicalize()
                    .map(strip_verbatim_prefix)
                    .map_err(|e| format!("canonicalize: {e}"));
            }
        }
    }
    Err(format!(
        "no library found in {} (tried: {})",
        dir.display(),
        tried.join(", ")
    ))
}

/// Binary container of a shipped backend library.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LibraryFormat {
    Elf,
    MachO,
    Pe,
    Unknown,
}

impl LibraryFormat {
    fn label(self) -> &'static str {
        match self {
            LibraryFormat::Elf => "Linux/ELF",
            LibraryFormat::MachO => "macOS/Mach-O",
            LibraryFormat::Pe => "Windows/PE",
            LibraryFormat::Unknown => "unrecognized",
        }
    }
}

fn detect_format(path: &Path) -> LibraryFormat {
    use std::io::Read;
    let mut magic = [0u8; 4];
    let Ok(mut file) = std::fs::File::open(path) else {
        return LibraryFormat::Unknown;
    };
    if file.read_exact(&mut magic).is_err() {
        return LibraryFormat::Unknown;
    }
    match magic {
        [0x7f, b'E', b'L', b'F'] => LibraryFormat::Elf,
        // Thin Mach-O (both endiannesses) and fat/universal binaries.
        [0xcf, 0xfa, 0xed, 0xfe]
        | [0xfe, 0xed, 0xfa, 0xcf]
        | [0xca, 0xfe, 0xba, 0xbe] => LibraryFormat::MachO,
        [b'M', b'Z', ..] => LibraryFormat::Pe,
        _ => LibraryFormat::Unknown,
    }
}

fn host_format() -> LibraryFormat {
    if cfg!(target_os = "macos") {
        LibraryFormat::MachO
    } else if cfg!(windows) {
        LibraryFormat::Pe
    } else {
        LibraryFormat::Elf
    }
}

fn detect_pe_machine(path: &Path) -> Option<u16> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos).ok()?;
    if &dos[0..2] != b"MZ" {
        return None;
    }
    let pe_offset = u32::from_le_bytes(dos[0x3c..0x40].try_into().ok()?) as u64;
    if pe_offset > 1024 * 1024 {
        return None;
    }
    file.seek(SeekFrom::Start(pe_offset)).ok()?;
    let mut pe = [0u8; 6];
    file.read_exact(&mut pe).ok()?;
    if &pe[0..4] != b"PE\0\0" {
        return None;
    }
    Some(u16::from_le_bytes([pe[4], pe[5]]))
}

fn host_pe_machine() -> Option<u16> {
    if cfg!(target_arch = "x86_64") {
        Some(0x8664)
    } else if cfg!(target_arch = "aarch64") {
        Some(0xaa64)
    } else if cfg!(target_arch = "x86") {
        Some(0x014c)
    } else {
        None
    }
}

fn pe_machine_label(machine: u16) -> &'static str {
    match machine {
        0x8664 => "x86_64",
        0xaa64 => "arm64",
        0x014c => "x86",
        _ => "unknown-arch",
    }
}

/// Reject a package built for another OS or PE architecture before `dlopen` /
/// `LoadLibraryExW` produces an opaque loader error. Users routinely pick the
/// wrong release asset because the zips differ only by a platform suffix.
fn ensure_platform_format(path: &Path) -> Result<(), String> {
    let format = detect_format(path);
    let expected = host_format();
    if format == LibraryFormat::Unknown || format == expected {
        if cfg!(windows) && format == LibraryFormat::Pe {
            if let (Some(actual), Some(host)) = (detect_pe_machine(path), host_pe_machine()) {
                if actual != host {
                    return Err(format!(
                        "plugin package contains a {} PE library ({}), but this host runs {}; \
                         install the {} build of the plugin",
                        pe_machine_label(actual),
                        path.display(),
                        pe_machine_label(host),
                        crate::updater::asset_platform()
                    ));
                }
            }
        }
        return Ok(());
    }
    Err(format!(
        "plugin package contains a {} library ({}), but this host runs {}; \
         install the {} build of the plugin",
        format.label(),
        path.display(),
        expected.label(),
        crate::updater::asset_platform()
    ))
}

/// Copy the shared-library sidecars the plugin package ships next to the
/// copied cdylib so the backend's dynamic dependencies resolve at load
/// time. Windows packages may carry `*.dll` (stt's `onnxruntime.dll`),
/// Linux packages `lib*.so*`; macOS backends statically embed everything,
/// so nothing matches there. Returns `(staged_name, source_path)` pairs. The
/// backend's own library is never counted as its own sidecar.
///
/// Note: import resolution is by image module name, so two plugins shipping
/// different versions of the same DLL would collide (first load wins).
/// Only stt ships a sidecar today.
fn stage_sidecars(library_path: &Path, load_dir: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    let pkg_dir = library_path
        .parent()
        .ok_or_else(|| format!("library has no parent dir: {}", library_path.display()))?;
    let backend_file = library_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_string();
    let mut staged = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for dir in [pkg_dir, &pkg_dir.join("assets")] {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().into_string().ok() else {
                continue;
            };
            if !is_sidecar_name(&name) || name == backend_file || !seen.insert(name.clone()) {
                continue;
            }
            let src = entry.path();
            std::fs::copy(&src, load_dir.join(&name))
                .map_err(|e| format!("copy sidecar {name} failed: {e}"))?;
            staged.push((name, src));
        }
    }
    Ok(staged)
}

/// What a shipped sidecar shared library looks like on this platform. Pure
/// std-string logic, so this compiles identically on every target.
fn is_sidecar_name(name: &str) -> bool {
    if cfg!(windows) {
        name.to_ascii_lowercase().ends_with(".dll")
    } else if cfg!(target_os = "linux") {
        name.starts_with("lib") && name.contains(".so")
    } else {
        // macOS backends statically embed their dependencies.
        false
    }
}

/// Format a `libloading::Error` with its full OS error chain and target path.
/// `libloading 0.9` changed `Display` to print only `"LoadLibraryExW failed"`
/// / `"dlopen failed"`, omitting `Error::source()` where the real Win32 error
/// message + code (`WindowsError`) or POSIX `dlerror()` lives.
fn format_lib_error(err: &libloading::Error, path: &Path) -> String {
    use std::error::Error as _;
    match err.source() {
        Some(src) => {
            #[cfg(windows)]
            {
                format!("{err}: {src} (Win32 {src:?}) [{}]", path.display())
            }
            #[cfg(not(windows))]
            {
                format!("{err}: {src} [{}]", path.display())
            }
        }
        None => format!("{err} [{}]", path.display()),
    }
}

#[cfg(windows)]
fn is_transient_windows_load_error(err: &libloading::Error) -> bool {
    use std::error::Error as _;
    const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    const ERROR_LOCK_VIOLATION: i32 = 33;
    let Some(code) = err
        .source()
        .and_then(|s| format!("{s:?}").parse::<i32>().ok())
    else {
        return false;
    };
    matches!(
        code,
        ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION
    )
}

#[cfg(windows)]
unsafe fn load_library_once(path: &Path) -> Result<Library, libloading::Error> {
    use libloading::os::windows::{
        Library as WinLibrary, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
    };
    // Prefer the safe explicit search flags (DLL directory + Application Dir +
    // System32 + AddDllDirectory), which also resolves sibling sidecar DLLs
    // next to the backend. Fall back to flags=0 (standard search including
    // PATH) if the restricted search fails.
    let search_flags = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS;
    match WinLibrary::load_with_flags(path, search_flags) {
        Ok(lib) => Ok(lib.into()),
        Err(first_err) => match WinLibrary::load_with_flags(path, 0) {
            Ok(lib) => Ok(lib.into()),
            Err(_) => Err(first_err),
        },
    }
}

#[cfg(not(windows))]
unsafe fn load_library_once(path: &Path) -> Result<Library, libloading::Error> {
    Library::new(path)
}

/// Load a freshly-copied DLL. On Windows, Defender/SmartScreen can hold a
/// transient lock right after `fs::copy`, making `LoadLibraryExW` fail briefly
/// with a sharing/access error before succeeding on retry. Deterministic loader
/// errors (missing dependency, bad arch, signature policy) fail immediately
/// instead of stalling startup. Non-Windows platforms call `Library::new`
/// directly without delay.
fn load_library(path: &Path) -> Result<Library, libloading::Error> {
    #[cfg(windows)]
    {
        const ATTEMPTS: u32 = 5;
        const DELAY: std::time::Duration = std::time::Duration::from_millis(400);
        let mut last_err = None;
        for attempt in 1..=ATTEMPTS {
            match unsafe { load_library_once(path) } {
                Ok(lib) => return Ok(lib),
                Err(e) => {
                    let detail = format_lib_error(&e, path);
                    let retryable = is_transient_windows_load_error(&e);
                    eprintln!(
                        "[plugins] load attempt {attempt}/{ATTEMPTS} failed (retryable={retryable}): {detail}"
                    );
                    last_err = Some(e);
                    if !retryable || attempt == ATTEMPTS {
                        break;
                    }
                    std::thread::sleep(DELAY);
                }
            }
        }
        Err(last_err.unwrap())
    }
    #[cfg(not(windows))]
    {
        unsafe { load_library_once(path) }
    }
}

/// Load `primary`, optionally falling back to `fallback` on Windows (e.g. the
/// original plugin DLL inside `%APPDATA%\dev.fl.companion\plugins\` when
/// loading the per-load copy from `%LOCALAPPDATA%\...\companion-plugin-libs\`
/// is blocked by Windows Defender / AV / security policy).
fn load_library_with_fallback(primary: &Path, fallback: Option<&Path>) -> Result<Library, String> {
    match load_library(primary) {
        Ok(lib) => Ok(lib),
        Err(primary_err) => {
            let primary_detail = format_lib_error(&primary_err, primary);
            #[cfg(windows)]
            if let Some(fb) = fallback {
                if fb != primary {
                    eprintln!(
                        "[plugins] primary load failed ({primary_detail}); trying original path {}",
                        fb.display()
                    );
                    match load_library(fb) {
                        Ok(lib) => return Ok(lib),
                        Err(fb_err) => {
                            let fb_detail = format_lib_error(&fb_err, fb);
                            return Err(format!(
                                "{primary_detail}; fallback {} also failed: {fb_detail}",
                                fb.display()
                            ));
                        }
                    }
                }
            }
            #[cfg(not(windows))]
            let _ = fallback;
            Err(primary_detail)
        }
    }
}

impl BackendInstance {
    /// Load `library`, create the plugin instance with a host bridge bound to
    /// `plugin_id`, `data_dir`, `plugin_dir`, and the manifest permissions
    /// (snapshot for the capability gate; `load` never sees the manifest).
    /// The bridge also carries the shared plugin-to-plugin capability
    /// registry so backends can provide capabilities during startup `init`.
    pub fn load(
        app: &tauri::AppHandle,
        library_path: &Path,
        plugin_id: &str,
        data_dir: PathBuf,
        plugin_dir: PathBuf,
        permissions: Vec<String>,
        capabilities: super::CapabilityRegistry,
    ) -> Result<Self, String> {
        // Resolve the actual library file. Manifests may carry a canonical
        // (often macOS) filename; on other platforms fall back to the
        // platform-appropriate name so one manifest works everywhere.
        let path = resolve_library_path(library_path, plugin_id)
            .map_err(|e| format!("backend library not found: {}", e))?;
        ensure_platform_format(&path)?;
        // dlopen dedupes by path for the lifetime of the process: re-importing
        // a plugin rewrites the same library path, and dyld hands back the
        // already-loaded image — the OLD code — so a "reloaded" backend keeps
        // serving stale tools and handlers no matter how many times the zip is
        // replaced (a removed chat tool survives every re-import until the app
        // restarts). Copy the library to a per-load unique path and load that,
        // so every import maps fresh code. Backends are never unloaded, so the
        // copy must stay on disk (lazy page-ins read from it after load).
        // Prefer the app cache dir over /tmp: hardened Linux setups mount /tmp
        // noexec (or confine it with SELinux/AppArmor), which makes dlopen of
        // the copy fail even though the package is fine.
        let unique_dir = app
            .path()
            .app_cache_dir()
            .map(|d| d.join("companion-plugin-libs"))
            .unwrap_or_else(|_| std::env::temp_dir().join("companion-plugin-libs"));
        std::fs::create_dir_all(&unique_dir).map_err(|e| e.to_string())?;
        let unique_name = format!(
            "{}-{}-{}",
            plugin_id,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
            path.file_name().and_then(|n| n.to_str()).unwrap_or("backend"),
        );
        let load_path = unique_dir.join(unique_name);
        std::fs::copy(&path, &load_path)
            .map_err(|e| format!("copy backend library failed: {e}"))?;
        // A package may ship dynamic sidecar libraries next to its backend
        // (e.g. stt on Windows/Linux: Moonshine's shared library / ONNX
        // Runtime riding along in assets/). Stage them next to the copy so
        // the loader finds them: Linux resolves through the cdylib's own
        // `RUNPATH=$ORIGIN`; Windows resolves import-table references
        // against already-loaded modules, so each sidecar is pre-loaded by
        // absolute path before the backend itself.
        let staged_sidecars = stage_sidecars(&path, &unique_dir)
            .map_err(|e| format!("stage sidecar libraries failed: {e}"))?;
        let mut sidecar_libs = Vec::new();
        if cfg!(windows) {
            for (name, src_path) in &staged_sidecars {
                let lib = load_library_with_fallback(&unique_dir.join(name), Some(src_path))
                    .map_err(|e| format!("load sidecar library {name} failed: {e}"))?;
                sidecar_libs.push(lib);
            }
        }
        let lib = load_library_with_fallback(&load_path, Some(&path))
            .map_err(|e| format!("load failed: {e}"))?;

        let abi: libloading::Symbol<AbiFn> =
            unsafe { lib.get(b"companion_plugin_abi_version") }
                .map_err(|e| format!("missing companion_plugin_abi_version: {}", format_lib_error(&e, &load_path)))?;
        if abi() != ABI_VERSION {
            return Err(format!(
                "backend ABI {} does not match host ABI {} (rebuild the plugin)",
                abi(),
                ABI_VERSION
            ));
        }

        let create: libloading::Symbol<CreateFn> =
            unsafe { lib.get(b"companion_plugin_create") }
                .map_err(|e| format!("missing companion_plugin_create: {}", format_lib_error(&e, &load_path)))?;
        let handle: libloading::Symbol<HandleFn> =
            unsafe { lib.get(b"companion_plugin_handle") }
                .map_err(|e| format!("missing companion_plugin_handle: {}", format_lib_error(&e, &load_path)))?;
        let tools: libloading::Symbol<ToolsFn> =
            unsafe { lib.get(b"companion_plugin_tools") }
                .map_err(|e| format!("missing companion_plugin_tools: {}", format_lib_error(&e, &load_path)))?;
        let destroy: libloading::Symbol<DestroyFn> =
            unsafe { lib.get(b"companion_plugin_destroy") }
                .map_err(|e| format!("missing companion_plugin_destroy: {}", format_lib_error(&e, &load_path)))?;
        let free_buffer: libloading::Symbol<FreeFn> =
            unsafe { lib.get(b"companion_plugin_free_buffer") }
                .map_err(|e| format!("missing companion_plugin_free_buffer: {}", format_lib_error(&e, &load_path)))?;

        // The bridge state must outlive the instance; the backend holds the
        // Arc so the raw pointer embedded in `HostBridge` never dangles.
        let bridge_state = Arc::new(bridge::BridgeState::new(
            app.clone(),
            plugin_id,
            data_dir,
            plugin_dir,
            permissions,
            capabilities,
        ));
        let native_bridge = HostBridge {
            user: Arc::as_ptr(&bridge_state) as *mut c_void,
            emit_event: bridge::emit_event,
            log: bridge::log,
            data_dir: bridge::data_dir,
            plugin_dir: bridge::plugin_dir,
            host_call: bridge::host_call,
            free_bridge_buffer: bridge::free_bridge_buffer,
        };

        let instance = create(native_bridge);
        if instance.is_null() {
            return Err("companion_plugin_create returned null".into());
        }

        let vtable = VTable {
            handle: *handle,
            tools: *tools,
            destroy: *destroy,
            free_buffer: *free_buffer,
        };
        Ok(BackendInstance {
            _lib: lib,
            _sidecars: sidecar_libs,
            vtable,
            instance: Some(InstancePtr(instance)),
            _bridge: Some(bridge_state),
        })
    }

    /// Destroy at most once while library and bridge are still alive.
    /// Synchronous plugin destruction has no host-enforced time bound.
    pub fn shutdown(&mut self) {
        if let Some(instance) = self.instance.take() {
            (self.vtable.destroy)(instance.0);
        }
    }

    /// Query live tools, serialized by the backend mutex. Empty after shutdown.
    pub fn tools(&self) -> Vec<companion_plugin_sdk::ToolDef> {
        let Some(instance) = self.instance.as_ref() else {
            return Vec::new();
        };
        let raw = (self.vtable.tools)(instance.0);
        if raw.is_null() {
            return Vec::new();
        }
        let bytes =
            unsafe { std::slice::from_raw_parts(raw.ptr, raw.len) }.to_vec();
        (self.vtable.free_buffer)(raw);
        serde_json::from_slice(&bytes).unwrap_or_default()
    }

    /// Route one request. `payload_json` must be a JSON document (use
    /// `"null"` for no payload). Returns the `value` half of the plugin's
    /// result envelope.
    pub fn call(&self, method: &str, payload_json: &str) -> Result<Value, String> {
        let instance = self.instance.as_ref().ok_or("plugin backend has shut down")?;
        let raw = (self.vtable.handle)(
            instance.0,
            method.as_ptr(),
            method.len(),
            payload_json.as_ptr(),
            payload_json.len(),
        );
        if raw.is_null() {
            return Err("plugin returned a null buffer".into());
        }
        let bytes =
            unsafe { std::slice::from_raw_parts(raw.ptr, raw.len) }.to_vec();
        (self.vtable.free_buffer)(raw);
        let envelope: Value = serde_json::from_slice(&bytes)
            .map_err(|e| format!("plugin returned invalid JSON envelope: {e}"))?;
        if envelope.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            Ok(envelope.get("value").cloned().unwrap_or(Value::Null))
        } else {
            Err(envelope
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("unknown plugin error")
                .to_string())
        }
    }
}

#[cfg(all(test, unix))]
pub(super) mod lifecycle_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    pub struct Counts {
        pub calls: AtomicUsize,
        pub tools: AtomicUsize,
        pub destroyed: AtomicUsize,
    }
    struct Fake {
        counts: Arc<Counts>,
        on_destroy: Option<Box<dyn FnOnce() + Send>>,
    }
    extern "C" fn handle(p: *mut c_void, _: *const u8, _: usize, _: *const u8, _: usize) -> RawBuffer {
        let fake = unsafe { &*(p as *const Fake) };
        fake.counts.calls.fetch_add(1, Ordering::SeqCst);
        RawBuffer::from_vec(br#"{"ok":true,"value":"synthetic"}"#.to_vec())
    }
    extern "C" fn tools(p: *mut c_void) -> RawBuffer {
        let fake = unsafe { &*(p as *const Fake) };
        fake.counts.tools.fetch_add(1, Ordering::SeqCst);
        RawBuffer::from_vec(b"[]".to_vec())
    }
    extern "C" fn destroy(p: *mut c_void) {
        let mut fake = unsafe { Box::from_raw(p as *mut Fake) };
        fake.counts.destroyed.fetch_add(1, Ordering::SeqCst);
        // Test callbacks record evidence only; no panic crosses the C ABI.
        if let Some(callback) = fake.on_destroy.take() { callback(); }
    }
    extern "C" fn free(raw: RawBuffer) { unsafe { drop(Vec::from_raw_parts(raw.ptr, raw.len, raw.cap)); } }

    pub fn fake(counts: Arc<Counts>, on_destroy: Option<Box<dyn FnOnce() + Send>>) -> BackendInstance {
        BackendInstance {
            _lib: libloading::os::unix::Library::this().into(),
            _sidecars: Vec::new(),
            vtable: VTable { handle, tools, destroy, free_buffer: free },
            instance: Some(InstancePtr(Box::into_raw(Box::new(Fake { counts, on_destroy })) as *mut c_void)),
            _bridge: None,
        }
    }

    #[test]
    fn shutdown_once_rejects_late_ffi_and_drop_is_idempotent() {
        let counts = Arc::new(Counts::default());
        let mut backend = fake(counts.clone(), None);
        assert_eq!(backend.call("read", "{}"), Ok(Value::String("synthetic".into())));
        assert!(backend.tools().is_empty());
        backend.shutdown();
        backend.shutdown();
        assert!(backend.call("read", "{}").unwrap_err().contains("shut down"));
        assert!(backend.tools().is_empty());
        drop(backend);
        assert_eq!(counts.calls.load(Ordering::SeqCst), 1);
        assert_eq!(counts.tools.load(Ordering::SeqCst), 1);
        assert_eq!(counts.destroyed.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn drop_without_explicit_shutdown_destroys_once() {
        let counts = Arc::new(Counts::default());
        drop(fake(counts.clone(), None));
        assert_eq!(counts.destroyed.load(Ordering::SeqCst), 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "companion-dylib-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_with_magic(dir: &Path, name: &str, magic: &[u8]) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, magic).unwrap();
        path
    }

    #[test]
    fn resolves_underscored_crate_name_from_hyphenated_id() {
        let dir = temp_dir("resolve");
        let ext = std::env::consts::DLL_EXTENSION;
        let expected = dir.join(format!("libdesktop_control_backend.{ext}"));
        std::fs::write(&expected, b"").unwrap();
        // Manifest still names the macOS artifact.
        let primary = dir.join("libdesktop_control_backend.dylib");
        let resolved = resolve_library_path(&primary, "desktop-control").unwrap();
        assert_eq!(resolved, expected.canonicalize().unwrap());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn resolution_error_lists_candidates() {
        let dir = temp_dir("missing");
        let err = resolve_library_path(&dir.join("libx_backend.dylib"), "desktop-control")
            .unwrap_err();
        assert!(err.contains("tried:"), "{err}");
        assert!(err.contains("desktop_control_backend"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn detects_library_containers() {
        let dir = temp_dir("format");
        let elf = write_with_magic(&dir, "elf", &[0x7f, b'E', b'L', b'F', 2, 1, 1, 0]);
        let macho = write_with_magic(&dir, "macho", &[0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
        let pe = write_with_magic(&dir, "pe", b"MZ\x90\x00");
        let junk = write_with_magic(&dir, "junk", b"nope");
        assert_eq!(detect_format(&elf), LibraryFormat::Elf);
        assert_eq!(detect_format(&macho), LibraryFormat::MachO);
        assert_eq!(detect_format(&pe), LibraryFormat::Pe);
        assert_eq!(detect_format(&junk), LibraryFormat::Unknown);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn foreign_platform_library_is_rejected_with_a_hint() {
        let dir = temp_dir("foreign");
        let magic: &[u8] = match host_format() {
            LibraryFormat::MachO => &[0x7f, b'E', b'L', b'F', 2, 1, 1, 0],
            _ => &[0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0],
        };
        let path = write_with_magic(&dir, "backend", magic);
        let err = ensure_platform_format(&path).unwrap_err();
        assert!(err.contains("install the"), "{err}");
        assert!(err.contains(crate::updater::asset_platform()), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\C:\Users\alice\alarms_backend.dll")),
            PathBuf::from(r"C:\Users\alice\alarms_backend.dll")
        );
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\alarms_backend.dll")),
            PathBuf::from(r"\\server\share\alarms_backend.dll")
        );
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"C:\already\plain.dll")),
            PathBuf::from(r"C:\already\plain.dll")
        );
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from("/unix/path.so")),
            PathBuf::from("/unix/path.so")
        );
    }

    #[test]
    fn detects_pe_machine_and_rejects_wrong_windows_arch() {
        let dir = temp_dir("pe-arch");
        let mut pe = vec![0u8; 0x88];
        pe[0..2].copy_from_slice(b"MZ");
        pe[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        pe[0x80..0x84].copy_from_slice(b"PE\0\0");
        let wrong_machine: u16 = match host_pe_machine() {
            Some(0x8664) => 0xaa64,
            _ => 0x8664,
        };
        pe[0x84..0x86].copy_from_slice(&wrong_machine.to_le_bytes());
        let path = write_with_magic(&dir, "wrong_arch.dll", &pe);
        assert_eq!(detect_pe_machine(&path), Some(wrong_machine));
        if cfg!(windows) {
            let err = ensure_platform_format(&path).unwrap_err();
            assert!(err.contains("PE library"), "{err}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn format_lib_error_includes_os_source_and_path() {
        let missing = std::env::temp_dir().join("companion-dylib-definitely-missing-12345.dll");
        let err = load_library(&missing).unwrap_err();
        let msg = format_lib_error(&err, &missing);
        assert!(msg.contains("companion-dylib-definitely-missing-12345.dll"), "{msg}");
        // Must include the underlying OS error source, not only "dlopen failed" / "LoadLibraryExW failed".
        assert!(msg.contains("companion-dylib-definitely-missing-12345.dll]"), "{msg}");
        assert!(msg.len() > "LoadLibraryExW failed []".len() + 40, "{msg}");
    }
}
