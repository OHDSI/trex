use duckdb_neo::{
    duckdb_entrypoint_c_api_v2,
    extension::Extension,
    scalar::ScalarFunctionBuilder,
    table_function::TableFunctionBuilder,
};
use std::error::Error;

mod hana_attach_registry;
mod hana_scan;
mod hana_execute;
mod hana_materialize;
mod hana_catalog;
mod hana_engine_listing;
mod hana_passthrough;
mod hana_pushdown;
mod hana_pushdown_params;
mod hana_rewrite;
mod hana_secrets;
mod hana_write;
mod v2_util;
pub mod hana_session_pool;

pub use hana_scan::{
    validate_hana_connection, parse_hana_url, safe_hana_connect, redact_url_password,
    HanaError, LogLevel, HanaLogger,
    HanaScanVTab, HanaScanAttachedVTab, HanaScanBindData, HanaScanInitData,
};
pub use hana_execute::{execute_hana_statement, HanaExecuteScalar};
pub use hana_session_pool::HanaEvictSessionScalar;
pub use hana_rewrite::{
    trex_hana_pushdown_abi_version, trex_hana_pushdown_classify, trex_hana_pushdown_free,
    trex_hana_pushdown_release_params, trex_hana_pushdown_release_session, trex_hana_pushdown_rewrite,
    TrexHanaParam, TrexHanaPushdown, TREX_HANA_PUSHDOWN_ABI_VERSION,
};
pub use hana_materialize::{run_materialize, HanaMaterializeCohortScalar};
pub use hana_write::{delete_rows, HanaInsert};
pub use hdbconnect::Connection as HanaConnection;

/// What the catalog declares for a table next to what the scan binds it to, for checking the two against a live
/// HANA. Not a stable interface.
#[doc(hidden)]
pub mod catalog_parity {
    pub use crate::hana_catalog::{
        load_row_counts, load_schema, load_schema_columns, scan_query, RowCounts, SchemaCatalog, SchemaColumns,
        TableColumns,
    };
    pub use crate::hana_scan::scan_columns;
}

/// The attach registry, for checking the pushdown rewriter against a live HANA without an engine. Not a stable
/// interface.
#[doc(hidden)]
pub mod attach_registry {
    /// Registers `url` under `alias` as `ATTACH url AS alias (TYPE hana)` does; returns the registration's generation.
    pub fn register(alias: &str, url: &str) -> u64 {
        crate::hana_attach_registry::register(alias, url, None, None)
    }

    /// Records what the attached catalog's callbacks would tell the engine when it binds `schema.table` for each of
    /// `tables` (the schema and table listings of the live HANA at `url`, and the tables' declared columns), as if an
    /// engine had run a query over them.
    pub fn list_and_bind_like_the_engine(
        alias: &str,
        generation: u64,
        url: &str,
        schema: &str,
        tables: &[&str],
    ) -> Result<(), String> {
        crate::hana_catalog::list_and_bind_like_the_engine(alias, generation, url, schema, tables)
    }

    /// Ends the registration of `alias` made with `generation`, as DETACH does.
    pub fn unregister(alias: &str, generation: u64) {
        crate::hana_attach_registry::unregister(alias, generation)
    }
}

/// Runs a pushed-down statement with the parameter values the rewriter kept for it, as `trex_hana_scan_attached` does,
/// for checking the rewriter against a live HANA without an engine. Not a stable interface.
#[doc(hidden)]
pub mod pushdown_params {
    /// The rows of `hana_sql` (rewritten for `alias` in session `session_id`) with the values kept under `token`
    /// bound; `Err` when none are kept for it, or when HANA fails (its error code only).
    pub fn query(
        connection: &crate::HanaConnection,
        token: u64,
        session_id: u64,
        alias: &str,
        hana_sql: &str,
    ) -> Result<Vec<hdbconnect::Row>, String> {
        let params = crate::hana_pushdown_params::lookup(token, session_id, alias, hana_sql)
            .ok_or_else(|| "no pushdown parameters for this statement".to_owned())?;
        let (rows, _statement) = crate::hana_pushdown_params::run(connection, hana_sql, &params.values)?;
        rows.into_iter().map(|row| row.map_err(|e| crate::hana_pushdown_params::withheld(&e))).collect()
    }

    /// Whether values are kept under `token`.
    pub fn kept(token: u64, session_id: u64, alias: &str, hana_sql: &str) -> bool {
        crate::hana_pushdown_params::lookup(token, session_id, alias, hana_sql).is_some()
    }
}

fn scan_builder(name: &str) -> TableFunctionBuilder<HanaScanVTab> {
    TableFunctionBuilder::new(name, HanaScanVTab::signature(), HanaScanVTab)
        .with_projection_pushdown(true)
        .with_filter_pushdown()
        .with_dynamic_filter_pushdown(true)
}

#[duckdb_entrypoint_c_api_v2(extension_name = "hana_scan", api_version = "v2.0.0")]
pub fn hana_scan_entrypoint(extension: &Extension) -> Result<(), Box<dyn Error>> {
    scan_builder("trex_hana_scan").register(extension)?;
    // Deprecated alias for external consumers
    scan_builder("hana_scan").register(extension)?;
    scan_builder("trex_hana_query").register(extension)?;
    TableFunctionBuilder::new("trex_hana_scan_attached", HanaScanAttachedVTab::signature(), HanaScanAttachedVTab)
        .with_projection_pushdown(true)
        .with_filter_pushdown()
        .with_dynamic_filter_pushdown(true)
        .register(extension)?;
    TableFunctionBuilder::new(
        "trex_hana_create_secret",
        hana_secrets::HanaCreateSecretVTab::signature(),
        hana_secrets::HanaCreateSecretVTab,
    )
    .register(extension)?;
    TableFunctionBuilder::new(
        "trex_hana_catalog_query",
        hana_passthrough::HanaCatalogQueryVTab::signature(),
        hana_passthrough::HanaCatalogQueryVTab,
    )
    .register(extension)?;
    for signature in HanaExecuteScalar::signatures(extension)? {
        ScalarFunctionBuilder::new("trex_hana_execute", signature, HanaExecuteScalar).register(extension)?;
    }
    ScalarFunctionBuilder::new(
        "trex_hana_evict_session",
        HanaEvictSessionScalar::signature(extension)?,
        HanaEvictSessionScalar,
    )
    .register(extension)?;
    ScalarFunctionBuilder::new(
        "trex_hana_materialize_cohort",
        HanaMaterializeCohortScalar::signature(extension)?,
        HanaMaterializeCohortScalar,
    )
    .register(extension)?;
    hana_catalog::register(extension)?;
    Ok(())
}
