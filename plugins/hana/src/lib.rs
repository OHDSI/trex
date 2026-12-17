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
mod hana_passthrough;
mod hana_pushdown;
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
pub use hana_materialize::{run_materialize, HanaMaterializeCohortScalar};
pub use hana_write::{delete_rows, HanaInsert};
pub use hdbconnect::Connection as HanaConnection;

/// What the catalog declares for a table next to what the scan binds it to, for checking the two against a live
/// HANA. Not a stable interface.
#[doc(hidden)]
pub mod catalog_parity {
    pub use crate::hana_catalog::{load_schema_columns, scan_query, SchemaColumns, TableColumns};
    pub use crate::hana_scan::scan_columns;
}

fn scan_builder(name: &str) -> TableFunctionBuilder<HanaScanVTab> {
    TableFunctionBuilder::new(name, HanaScanVTab::signature(), HanaScanVTab)
        .with_projection_pushdown(true)
        .with_filter_pushdown()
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
