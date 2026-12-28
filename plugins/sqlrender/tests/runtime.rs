//! Exercise the exact discovery code embedded in trexas, without building V8.
#![cfg(target_os = "linux")]
#[path = "../../runtime/ext/trex/sqlrender.rs"]
mod runtime;

#[test]
#[ignore = "requires make debug"]
fn loaded_extension_is_shared_with_workers() {
    use std::ffi::CString;
    let dir = std::fs::canonicalize("build/debug/extension/sqlrender").unwrap();
    std::env::set_var("EXTENSION_DIR", &dir);
    let request = r#"["version",[]]"#;
    // Discovery must not load arbitrary binaries, and an early miss must be retryable.
    assert!(runtime::dispatch(request).is_err());
    let path = CString::new(dir.join("sqlrender.trex").as_os_str().as_encoded_bytes()).unwrap();
    let handle = unsafe { libc::dlopen(path.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
    assert!(!handle.is_null());
    let result = runtime::dispatch(request).unwrap();
    assert_eq!(
        result,
        serde_json::json!({"Ok":env!("SQLRENDER_REV")}).to_string()
    );
    unsafe {
        libc::dlclose(handle);
    }
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                let bad = runtime::dispatch("malformed").unwrap();
                assert!(bad.contains("InvalidOption"));
                assert_eq!(runtime::dispatch(request).unwrap(), result);
            });
        }
    });
}
