//! Resolve the versioned ABI of the extension Trex has already loaded. Never load
//! a library from a request or execute SQL recursively inside a parse callback.
use std::ffi::{c_char, CStr, CString};
use std::sync::{Mutex, OnceLock};

type Call = unsafe extern "C" fn(*const c_char) -> *mut c_char;
type Free = unsafe extern "C" fn(*mut c_char);
static API: OnceLock<(Call, Free)> = OnceLock::new();

#[cfg(target_os = "linux")]
fn resolve() -> Option<(Call, Free)> {
    let dirs =
        std::env::var("EXTENSION_DIR").unwrap_or_else(|_| "/usr/lib/trexsql/extensions".into());
    for dir in dirs.split(':').map(str::trim).filter(|dir| !dir.is_empty()) {
        for name in ["sqlrender.trex", "sqlrender.duckdb_extension"] {
            let Ok(path) = std::path::Path::new(dir).join(name).canonicalize() else {
                continue;
            };
            let Ok(path) = CString::new(path.as_os_str().as_encoded_bytes()) else {
                continue;
            };
            // SAFETY: RTLD_NOLOAD only increments an existing loader reference.
            // Retain that reference for the life of the cached function pointers.
            unsafe {
                let handle = libc::dlopen(path.as_ptr(), libc::RTLD_NOW | libc::RTLD_NOLOAD);
                if handle.is_null() {
                    continue;
                }
                let call = libc::dlsym(handle, c"trex_sqlrender_call_v1".as_ptr());
                let free = libc::dlsym(handle, c"trex_sqlrender_free_v1".as_ptr());
                if !call.is_null() && !free.is_null() {
                    return Some((
                        std::mem::transmute::<*mut libc::c_void, Call>(call),
                        std::mem::transmute::<*mut libc::c_void, Free>(free),
                    ));
                }
                libc::dlclose(handle);
            }
        }
    }
    None
}

#[cfg(not(target_os = "linux"))]
fn resolve() -> Option<(Call, Free)> {
    None
}

pub fn dispatch(request: &str) -> Result<String, &'static str> {
    // Serialize the first lookup across workers. Do not cache a miss during startup.
    let (call, free) = match API.get() {
        Some(api) => api,
        None => {
            static INIT: Mutex<()> = Mutex::new(());
            let _guard = INIT.lock().unwrap_or_else(|error| error.into_inner());
            if API.get().is_none() {
                let api = resolve().ok_or("SQLRender extension unavailable")?;
                let _ = API.set(api);
            }
            API.get().ok_or("SQLRender extension unavailable")?
        }
    };
    let input = CString::new(request).map_err(|_| "Invalid SQLRender request")?;
    // SAFETY: v1 consumes a borrowed C string synchronously and returns either
    // NULL or an owned JSON C string. Copy it before freeing via the same library.
    unsafe {
        let output = call(input.as_ptr());
        if output.is_null() {
            return Err("SQLRender extension failed");
        }
        let response = CStr::from_ptr(output).to_str().map(str::to_owned);
        free(output);
        response.map_err(|_| "Invalid SQLRender response")
    }
}
