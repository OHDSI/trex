//! HANA connection URLs kept by name, so an ATTACH does not carry a password in its path: `duckdb_databases()`
//! shows every attached database's path and options to any SQL user.
//!
//! ```sql
//! SELECT * FROM trex_hana_create_secret('h_secret', url = 'hdbsqls://USER:PASSWORD@host:30015/HDB');
//! ATTACH 'hdbsqls://USER@host:30015/HDB' AS h (TYPE hana, SECRET 'h_secret');
//! ```
//!
//! The ATTACH path must be the secret's URL without its password, so a secret only ever connects to the system it
//! was created for: naming it in an ATTACH to another host does not send the password there.
//!
//! The engine has no API for an extension to read its own secrets (`CREATE SECRET`), so the extension keeps them.
//! They live in this process only, are never returned by any function, and are matched case-insensitively. Replacing
//! a secret does not change a database already attached with it.

use std::collections::HashMap;
use std::error::Error;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use duckdb_neo::{
    bind_arguments::BindArgument,
    connection::Context,
    data_chunk::DataChunkRef,
    signature::{FunctionParameter, FunctionParameterKind, SignatureBuilder},
    table_function::{BindFunctionHandle, ExecColumnInfo, InitColumnData, TableFunctionCallbacks},
    types::Any,
    DuckDBType,
};

use crate::hana_scan::{parse_hana_url, HanaError};
use crate::v2_util::{arg_string, arg_varchar, bind_error, exec_error, positional};

static SECRETS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn secrets() -> std::sync::MutexGuard<'static, HashMap<String, String>> {
    SECRETS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// Keeps the connection URL `url` (credentials included) under `name`, replacing any URL kept under it.
pub(crate) fn create(name: &str, url: &str) -> Result<(), Box<dyn Error>> {
    if name.trim().is_empty() {
        return Err(HanaError::new("HANA secret name cannot be empty"));
    }
    // Checks the form and that user and password are given; the error never quotes the URL.
    parse_hana_url(url)?;
    secrets().insert(name.to_lowercase(), url.to_owned());
    Ok(())
}

/// `url` without the password: `scheme://USER:PASSWORD@rest` becomes `scheme://USER@rest`. The user ends at the first
/// `:` and the password at the last `@`, as `parse_hana_url` reads them.
fn without_password(url: &str) -> Option<String> {
    let scheme_len = url.find("://")? + 3;
    let rest = &url[scheme_len..];
    let at = rest.rfind('@')?;
    let user = rest[..at].split(':').next()?;
    Some(format!("{}{user}{}", &url[..scheme_len], &rest[at..]))
}

/// The connection URL of secret `name` for an ATTACH of `path`, which must be that URL without its password. Errors
/// name the secret, never a URL.
pub(crate) fn url_for_attach(path: &str, name: &str) -> Result<String, Box<HanaError>> {
    let url = secrets()
        .get(&name.to_lowercase())
        .cloned()
        .ok_or_else(|| HanaError::new(&format!("No HANA secret named \"{name}\" (see trex_hana_create_secret)")))?;
    if without_password(&url).as_deref() != Some(path) {
        return Err(HanaError::new(&format!(
            "A HANA ATTACH with SECRET '{name}' must name the secret's URL without its password: \
             hdbsql[s]://USER@host:port/DB[?...]"
        )));
    }
    Ok(url)
}

/// `trex_hana_create_secret(name, url = '...')`: keeps a connection URL for `ATTACH ... (TYPE hana, SECRET name)`.
/// Returns one row holding the name. `url` is a named parameter, apart from the name.
pub struct HanaCreateSecretVTab;

#[derive(Debug, Clone)]
pub struct CreateSecretBindData {
    name: String,
    url: String,
}

impl HanaCreateSecretVTab {
    pub fn signature() -> SignatureBuilder {
        SignatureBuilder::new()
            .param(positional::<String>(0)) // name
            .param(
                FunctionParameter::new::<Any>("url")
                    .default_value(String::new())
                    .kind(FunctionParameterKind::Named),
            )
    }

    fn bind_inner(context: &Context, arguments: &[BindArgument]) -> Result<CreateSecretBindData, Box<dyn Error>> {
        let name = arg_string(arguments, 0)?;
        let url = arg_varchar(context, arguments, 1)?;
        if name.trim().is_empty() {
            return Err(HanaError::new("HANA secret name cannot be empty"));
        }
        if url.is_empty() {
            return Err(HanaError::new("trex_hana_create_secret needs url = 'hdbsql[s]://USER:PASSWORD@host:port/DB'"));
        }
        Ok(CreateSecretBindData { name, url })
    }
}

impl TableFunctionCallbacks for HanaCreateSecretVTab {
    type BindData = CreateSecretBindData;
    /// Whether the row has been emitted.
    type GlobalState = AtomicBool;
    type LocalState = ();

    fn bind(
        &self,
        context: &Context,
        arguments: Vec<BindArgument>,
        bind_handle: BindFunctionHandle<'_>,
    ) -> duckdb_neo::Result<Self::BindData> {
        let bind_data = Self::bind_inner(context, &arguments).map_err(bind_error)?;
        bind_handle.add_result_column("name", &String::logical_type(context)?)?;
        Ok(bind_data)
    }

    fn init_global_state(
        &self,
        bind_data: &Self::BindData,
        _context: &Context,
        _column_data: InitColumnData<'_>,
    ) -> duckdb_neo::Result<(Option<Self::GlobalState>, Option<usize>)> {
        create(&bind_data.name, &bind_data.url).map_err(exec_error)?;
        Ok((Some(AtomicBool::new(false)), Some(1)))
    }

    fn exec(
        &self,
        bind_data: &Self::BindData,
        global_state: Option<&Self::GlobalState>,
        _local_state: Option<&mut Self::LocalState>,
        _context: &Context,
        mut output: DataChunkRef<'_>,
        _column_info: ExecColumnInfo<'_>,
    ) -> duckdb_neo::Result<()> {
        if global_state.is_some_and(|emitted| emitted.swap(true, Ordering::AcqRel)) {
            return Ok(());
        }
        let mut vector = output.get_vector_at_mut::<String>(0)?;
        vector.set_size(1)?;
        vector.writer()?.set(0, Some(bind_data.name.as_str()))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The secrets are process-wide and tests run in parallel: every test uses its own names.

    #[test]
    fn the_password_is_left_out() {
        assert_eq!(
            without_password("hdbsqls://ADMIN:p@ss:w'd@hana.example:30013/HXE?db=HXE&x").as_deref(),
            Some("hdbsqls://ADMIN@hana.example:30013/HXE?db=HXE&x")
        );
        assert_eq!(without_password("hdbsql://U:pw@h:30015/HDB").as_deref(), Some("hdbsql://U@h:30015/HDB"));
        assert_eq!(without_password("hdbsql://h:30015/HDB"), None);
    }

    #[test]
    fn a_secret_attaches_only_its_own_url() {
        create("Sec_Own", "hdbsqls://ADMIN:s3cret@hana:30013/HXE?db=HXE").unwrap();
        assert_eq!(
            url_for_attach("hdbsqls://ADMIN@hana:30013/HXE?db=HXE", "sec_own").unwrap(),
            "hdbsqls://ADMIN:s3cret@hana:30013/HXE?db=HXE"
        );
        for path in [
            "hdbsqls://ADMIN@evil:30013/HXE?db=HXE",
            "hdbsqls://OTHER@hana:30013/HXE?db=HXE",
            "hdbsqls://ADMIN:s3cret@hana:30013/HXE?db=HXE",
            "hdbsql://ADMIN@hana:30013/HXE?db=HXE",
        ] {
            let err = url_for_attach(path, "SEC_OWN").unwrap_err().to_string();
            assert!(err.contains("must name the secret's URL without its password"), "{path}: {err}");
            assert!(!err.contains("s3cret") && !err.contains("hana:"), "{err}");
        }
    }

    #[test]
    fn a_secret_is_replaced_by_name() {
        create("sec_replace", "hdbsql://U:first@h:30015/HDB").unwrap();
        create("SEC_REPLACE", "hdbsql://U:second@h:30015/HDB").unwrap();
        assert_eq!(url_for_attach("hdbsql://U@h:30015/HDB", "Sec_Replace").unwrap(), "hdbsql://U:second@h:30015/HDB");
        let err = url_for_attach("hdbsql://U@h:30015/HDB", "sec_missing").unwrap_err().to_string();
        assert!(err.contains("No HANA secret named \"sec_missing\""), "{err}");
    }

    #[test]
    fn bad_secrets_are_refused_without_quoting_them() {
        assert!(create(" ", "hdbsql://U:pw@h:30015/HDB").is_err());
        let err = create("sec_bad", "hdbsql://U@h:30015/HDB").unwrap_err().to_string();
        assert!(!err.contains("U@h"), "{err}");
        let err = create("sec_bad", "postgres://U:s3cret@h/db").unwrap_err().to_string();
        assert!(!err.contains("s3cret"), "{err}");
        assert!(url_for_attach("hdbsql://U@h:30015/HDB", "sec_bad").is_err());
    }
}
