//! `trex_hana_catalog_query(catalog, query)`: runs a HANA query verbatim on the HANA system an attached catalog
//! points to, so filters, joins, sorting and limits run on HANA instead of over full table scans.

use std::collections::HashMap;
use std::error::Error;
use std::sync::{Mutex, OnceLock};

use duckdb_neo::{
    bind_arguments::BindArgument,
    connection::Context,
    data_chunk::DataChunkRef,
    signature::SignatureBuilder,
    table_function::{BindFunctionHandle, ExecColumnInfo, InitColumnData, TableFunctionCallbacks},
};

use crate::hana_scan::{HanaError, HanaScanBindData, HanaScanInitData, HanaScanVTab};
use crate::v2_util::{arg_string, bind_error, positional};

/// Connection URL of every attached HANA catalog, by lower-cased catalog name (catalog names are case-insensitive).
static ATTACHED: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn attached() -> &'static Mutex<HashMap<String, String>> {
    ATTACHED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Records that `catalog` is attached to the HANA system at `url`; a later ATTACH under the same name replaces it.
pub(crate) fn remember_catalog(catalog: &str, url: &str) {
    attached()
        .lock()
        .expect("attached HANA catalogs mutex poisoned")
        .insert(catalog.to_lowercase(), url.to_string());
}

fn catalog_url(catalog: &str) -> Option<String> {
    attached()
        .lock()
        .expect("attached HANA catalogs mutex poisoned")
        .get(&catalog.to_lowercase())
        .cloned()
}

/// `query` with leading whitespace and SQL comments removed.
fn strip_leading_noise(query: &str) -> &str {
    let mut rest = query;
    loop {
        rest = rest.trim_start();
        if let Some(after) = rest.strip_prefix("--") {
            rest = after.find('\n').map_or("", |end| &after[end + 1..]);
        } else if let Some(after) = rest.strip_prefix("/*") {
            match after.find("*/") {
                Some(end) => rest = &after[end + 2..],
                None => return "",
            }
        } else {
            return rest;
        }
    }
}

/// Whether `query` is a single read statement: it starts with SELECT or WITH and has no statement separator outside
/// string literals, quoted identifiers and comments.
pub(crate) fn is_single_read(query: &str) -> bool {
    let body = strip_leading_noise(query);
    let keyword: String = body.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
    if !keyword.eq_ignore_ascii_case("SELECT") && !keyword.eq_ignore_ascii_case("WITH") {
        return false;
    }
    let trimmed = body.trim_end().trim_end_matches(';');
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            quote @ (b'\'' | b'"') => {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == quote {
                        if bytes.get(i + 1) == Some(&quote) {
                            i += 1;
                        } else {
                            break;
                        }
                    }
                    i += 1;
                }
            }
            b'-' if bytes.get(i + 1) == Some(&b'-') => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i += 1;
            }
            b';' => return false,
            _ => {}
        }
        i += 1;
    }
    true
}

pub struct HanaCatalogQueryVTab;

impl HanaCatalogQueryVTab {
    pub fn signature() -> SignatureBuilder {
        SignatureBuilder::new()
            .param(positional::<String>(0)) // catalog
            .param(positional::<String>(1)) // query
    }

    fn bind_inner(arguments: &[BindArgument]) -> Result<HanaScanBindData, Box<dyn Error>> {
        let catalog = arg_string(arguments, 0)?;
        let query = arg_string(arguments, 1)?;
        if !is_single_read(&query) {
            return Err(HanaError::new("trex_hana_catalog_query runs a single SELECT or WITH query"));
        }
        let url = catalog_url(&catalog)
            .ok_or_else(|| HanaError::new(&format!("No HANA catalog named \"{catalog}\" is attached")))?;
        HanaScanVTab::bind_query(&query, url, 0)
    }
}

impl TableFunctionCallbacks for HanaCatalogQueryVTab {
    type BindData = HanaScanBindData;
    type GlobalState = HanaScanInitData;
    type LocalState = ();

    fn bind(
        &self,
        context: &Context,
        arguments: Vec<BindArgument>,
        bind_handle: BindFunctionHandle<'_>,
    ) -> duckdb_neo::Result<Self::BindData> {
        let bind_data = Self::bind_inner(&arguments).map_err(bind_error)?;
        HanaScanVTab::declare_columns(context, &bind_data, &bind_handle)?;
        Ok(bind_data)
    }

    fn init_global_state(
        &self,
        bind_data: &Self::BindData,
        context: &Context,
        column_data: InitColumnData<'_>,
    ) -> duckdb_neo::Result<(Option<Self::GlobalState>, Option<usize>)> {
        HanaScanVTab.init_global_state(bind_data, context, column_data)
    }

    fn exec(
        &self,
        bind_data: &Self::BindData,
        global_state: Option<&Self::GlobalState>,
        local_state: Option<&mut Self::LocalState>,
        context: &Context,
        output: DataChunkRef<'_>,
        column_info: ExecColumnInfo<'_>,
    ) -> duckdb_neo::Result<()> {
        HanaScanVTab.exec(bind_data, global_state, local_state, context, output, column_info)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_single_reads() {
        assert!(is_single_read("SELECT 1 FROM DUMMY"));
        assert!(is_single_read("  with x as (select 1 a from dummy) select a from x;"));
        assert!(is_single_read("-- note\n/* c */ SELECT 'a;b', \"x;y\" FROM DUMMY -- trailing; comment"));
        assert!(is_single_read("SELECT 'it''s; fine' FROM DUMMY"));
    }

    #[test]
    fn rejects_writes_and_batches() {
        assert!(!is_single_read("DELETE FROM T"));
        assert!(!is_single_read("CREATE TABLE T (A INT)"));
        assert!(!is_single_read("SELECT 1 FROM DUMMY; DROP TABLE T"));
        assert!(!is_single_read("/* SELECT */ UPDATE T SET A = 1"));
        assert!(!is_single_read("SELECTX 1"));
        assert!(!is_single_read(""));
    }

    #[test]
    fn resolves_catalogs_case_insensitively() {
        remember_catalog("Demo_HANA__srcdb", "hdbsql://u:p@h:1/D");
        assert_eq!(catalog_url("demo_hana__SRCDB").as_deref(), Some("hdbsql://u:p@h:1/D"));
        assert_eq!(catalog_url("other__srcdb"), None);
    }
}
