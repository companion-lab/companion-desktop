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

/// Resolve the library file to load. Prefers the manifest's named path; if it
/// doesn't exist, tries platform-appropriate names derived from `plugin_id`.
/// This keeps manifests portable across macOS/Linux/Windows.
fn resolve_library_path(primary: &Path, plugin_id: &str) -> Result<PathBuf, String> {
    if primary.exists() {
        return primary
            .canonicalize()
            .map_err(|e| format!("canonicalize: {e}"));
    }
    let dir = primary.parent().unwrap_or_else(|| Path::new("."));
    // Platform-default candidates, most specific first.
    let ext = std::env::consts::DLL_EXTENSION;
    let prefix = std::env::consts::DLL_PREFIX;
    let mut candidates: Vec<String> = vec![
        format!("{prefix}{}_backend.{}", plugin_id, ext),
        format!("{}_backend.{}", plugin_id, ext),
    ];
    // Cross-platform fallbacks (in case a manifest ships a macOS name on
    // Windows/Linux or vice versa).
    for (p, e) in [("lib", "dylib"), ("lib", "so"), ("", "dll")] {
        let name = format!("{}{}_backend.{}", p, plugin_id, e);
        if !candidates.contains(&name) {
            candidates.push(name);
        }
    }
    for c in &candidates {
        let p = dir.join(c);
        if p.exists() {
            return p
                .canonicalize()
                .map_err(|e| format!("canonicalize: {e}"));
        }
    }
    Err(format!("no library found in {}", dir.display()))
}

/// Copy the shared-library sidecars the plugin package ships next to the
/// copied cdylib so the backend's dynamic dependencies resolve at load
/// time. Windows packages may carry `*.dll` (stt's `onnxruntime.dll`),
/// Linux packages `lib*.so*`; macOS backends statically embed everything,
/// so nothing matches there. Returns the staged file names. The backend's
/// own library is never counted as its own sidecar.
///
/// Note: import resolution is by image module name, so two plugins shipping
/// different versions of the same DLL would collide (first load wins).
/// Only stt ships a sidecar today.
fn stage_sidecars(library_path: &Path, load_dir: &Path) -> Result<Vec<String>, String> {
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
            std::fs::copy(entry.path(), load_dir.join(&name))
                .map_err(|e| format!("copy sidecar {name} failed: {e}"))?;
            staged.push(name.to_string());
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
        // dlopen dedupes by path for the lifetime of the process: re-importing
        // a plugin rewrites the same library path, and dyld hands back the
        // already-loaded image — the OLD code — so a "reloaded" backend keeps
        // serving stale tools and handlers no matter how many times the zip is
        // replaced (a removed chat tool survives every re-import until the app
        // restarts). Copy the library to a per-load unique path and load that,
        // so every import maps fresh code. Stale copies are small and die with
        // the OS temp dir. Backends are never unloaded, so the copy must stay
        // on disk (lazy page-ins read from it after load).
        let unique_dir = std::env::temp_dir().join("companion-plugin-libs");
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
            for name in &staged_sidecars {
                let lib = unsafe { Library::new(unique_dir.join(name)) }
                    .map_err(|e| format!("load sidecar library {name} failed: {e}"))?;
                sidecar_libs.push(lib);
            }
        }
        let lib = unsafe { Library::new(&load_path) }.map_err(|e| format!("load failed: {e}"))?;

        let abi: libloading::Symbol<AbiFn> =
            unsafe { lib.get(b"companion_plugin_abi_version") }
                .map_err(|e| format!("missing companion_plugin_abi_version: {e}"))?;
        if abi() != ABI_VERSION {
            return Err(format!(
                "backend ABI {} does not match host ABI {} (rebuild the plugin)",
                abi(),
                ABI_VERSION
            ));
        }

        let create: libloading::Symbol<CreateFn> =
            unsafe { lib.get(b"companion_plugin_create") }
                .map_err(|e| format!("missing companion_plugin_create: {e}"))?;
        let handle: libloading::Symbol<HandleFn> =
            unsafe { lib.get(b"companion_plugin_handle") }
                .map_err(|e| format!("missing companion_plugin_handle: {e}"))?;
        let tools: libloading::Symbol<ToolsFn> =
            unsafe { lib.get(b"companion_plugin_tools") }
                .map_err(|e| format!("missing companion_plugin_tools: {e}"))?;
        let destroy: libloading::Symbol<DestroyFn> =
            unsafe { lib.get(b"companion_plugin_destroy") }
                .map_err(|e| format!("missing companion_plugin_destroy: {e}"))?;
        let free_buffer: libloading::Symbol<FreeFn> =
            unsafe { lib.get(b"companion_plugin_free_buffer") }
                .map_err(|e| format!("missing companion_plugin_free_buffer: {e}"))?;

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
