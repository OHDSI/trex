mod api;

use duckdb_neo::{
    connection::Context,
    data_chunk::VectorCollection,
    duckdb_entrypoint_c_api_v2,
    error::{DuckDBError, Error},
    extension::Extension,
    scalar::{ScalarCallbacks, ScalarFunctionBuilder},
    signature::{FunctionParameter, FunctionParameterKind, SignatureBuilder},
    vector::{Unknown, Vector},
    DuckDBType,
};
use std::ffi::{c_char, CStr, CString};

struct Scalar(&'static str, usize);

impl ScalarCallbacks for Scalar {
    type BindData = ();
    type InitData = ();

    fn exec(
        &self,
        _: Option<&()>,
        _: Option<&mut ()>,
        _: &Context,
        input: &mut VectorCollection,
        output: Vector<'_, Unknown>,
    ) -> duckdb_neo::Result<()> {
        let rows = input.row_count()?;
        let mut output = output.cast::<String>()?;
        output.set_size(rows)?;
        let mut writer = output.writer()?;
        for row in 0..rows {
            let mut args = Vec::with_capacity(self.1);
            for col in 0..self.1 {
                if let Some(value) = input.get_vector_at::<String>(col)?.reader()?.get(row)? {
                    args.push(value.to_string());
                }
            }
            if args.len() != self.1 {
                writer.set(row, None)?;
                continue;
            }
            let value = api::invoke(self.0, &args).map_err(|failure| Error {
                code: DuckDBError::InputInvalid,
                message: serde_json::json!(failure).to_string(),
            })?;
            writer.set(row, Some(value.as_str()))?;
        }
        Ok(())
    }
}

#[duckdb_entrypoint_c_api_v2(extension_name = "sqlrender", api_version = "v2.0.0")]
pub fn sqlrender_entrypoint(extension: &Extension) -> Result<(), Box<dyn std::error::Error>> {
    for (name, arity) in api::FUNCTIONS {
        let mut signature = SignatureBuilder::new();
        for col in 0..arity {
            signature = signature.param(
                FunctionParameter::new::<String>(format!("col{col}"))
                    .kind(FunctionParameterKind::PositionalOnly),
            );
        }
        ScalarFunctionBuilder::new(
            format!("trex_sqlrender_{name}"),
            signature.return_type(String::logical_type(extension)?),
            Scalar(name, arity),
        )
        .register(extension)?;
    }
    Ok(())
}

// The runtime calls this directly, without acquiring a pool worker or executing nested SQL.
// JSON keeps allocators, Rust layouts and unwind boundaries private to each extension.
fn dispatch(request: &[u8]) -> Result<String, api::Failure> {
    let (operation, args): (String, Vec<String>) = serde_json::from_slice(request)
        .map_err(|_| api::Failure::new("InvalidOption", "Invalid SQLRender request"))?;
    api::invoke(&operation, &args)
}

/// # Safety
/// `request` must be a valid NUL-terminated string for this call. Release the returned
/// JSON string once with trex_sqlrender_free_v1. NULL indicates an internal failure.
#[no_mangle]
pub unsafe extern "C" fn trex_sqlrender_call_v1(request: *const c_char) -> *mut c_char {
    if request.is_null() {
        return std::ptr::null_mut();
    }
    std::panic::catch_unwind(|| {
        let result = dispatch(CStr::from_ptr(request).to_bytes());
        let json = serde_json::to_vec(&result).ok()?;
        Some(CString::new(json).ok()?.into_raw())
    })
    .ok()
    .flatten()
    .unwrap_or(std::ptr::null_mut())
}

/// # Safety
/// `response` must be NULL or an unfreed result of trex_sqlrender_call_v1.
#[no_mangle]
pub unsafe extern "C" fn trex_sqlrender_free_v1(response: *mut c_char) {
    if !response.is_null() {
        drop(CString::from_raw(response));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn call(request: Value) -> Value {
        let text = CString::new(request.to_string()).unwrap();
        unsafe {
            let reply = trex_sqlrender_call_v1(text.as_ptr());
            assert!(!reply.is_null());
            let result = serde_json::from_slice(CStr::from_ptr(reply).to_bytes()).unwrap();
            trex_sqlrender_free_v1(reply);
            result
        }
    }

    #[test]
    fn hana_schemas_and_types() {
        let options = json!({"paramStyle":"dollar","paramTypes":["number"],
                             "schemaPlaceholders":{"SCHEMA":"cdm"}})
        .to_string();
        for target in ["postgresql", "duckdb"] {
            let result = call(json!([
                "translate",
                [
                    "SELECT * FROM $$SCHEMA$$.person WHERE person_id = ?",
                    "hana",
                    target,
                    options
                ]
            ]));
            let sql = result["Ok"].as_str().expect("translated SQL");
            assert!(
                sql.contains("cdm") && sql.contains("$1") && !sql.contains("$$SCHEMA$$"),
                "{sql}"
            );
        }
    }

    #[test]
    fn structured_errors_do_not_poison_the_next_call() {
        for (target, options, kind) in [
            ("bad", "{}", "UnknownDialect"),
            ("duckdb", "{", "InvalidOption"),
            ("duckdb", r#"{"paramTypes":["bad"]}"#, "InvalidOption"),
        ] {
            let result = call(json!(["translate", ["SELECT 1", "hana", target, options]]));
            assert_eq!(result["Err"]["kind"], kind);
        }
        let result = call(json!([
            "translate",
            [
                "SELECT * FROM t WHERE x LIKE_REGEXPR 'a' FLAG 'z'",
                "hana",
                "duckdb",
                "{}"
            ]
        ]));
        assert_eq!(result["Err"]["kind"], "Unsupported");
        assert!(result["Err"]["construct"].is_string());
        assert_eq!(
            call(json!(["render", ["SELECT @id", r#"{"id":"1"}"#]]))["Ok"],
            "SELECT 1"
        );
    }
}
