// Checks, read-only, that the columns the HANA catalog declares for each table and view equal the columns the
// scan binds the same table to.
//
//   HANA_TEST_URL=hdbsql://user:pass@host:port/DB \
//   HANA_TEST_PARITY_SCHEMAS=CDM,VOCAB \
//   cargo test --test catalog_parity_integration -- --nocapture
//
// HANA_TEST_PARITY_SCHEMAS defaults to the connection's current schema.

use hana_scan::catalog_parity::{load_schema_columns, scan_columns, scan_query};
use hana_scan::{HanaConnection, safe_hana_connect};

mod common;

fn parity_schemas(connection: &HanaConnection) -> Vec<String> {
    let configured: Vec<String> = std::env::var("HANA_TEST_PARITY_SCHEMAS")
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if !configured.is_empty() {
        return configured;
    }
    let rows = connection.query("SELECT CURRENT_SCHEMA FROM DUMMY").expect("read the current schema");
    rows.into_iter()
        .filter_map(|row| row.ok())
        .filter_map(|row| row[0].clone().try_into::<Option<String>>().ok().flatten())
        .collect()
}

#[test]
fn catalog_columns_match_scan_columns() {
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping catalog_columns_match_scan_columns: {}", config.skip_reason);
        return;
    }
    let connection = safe_hana_connect(config.connection_url.clone()).expect("connect to HANA");

    let mut compared = 0usize;
    let mut fallback = 0usize;
    let mut unpreparable = 0usize;
    let mut mismatches = Vec::new();

    for schema in parity_schemas(&connection) {
        let catalog = load_schema_columns(&connection, &schema)
            .unwrap_or_else(|e| panic!("load the column catalog of {schema}: {e}"));
        let mut tables: Vec<_> = catalog.into_iter().collect();
        tables.sort_by(|a, b| a.0.cmp(&b.0));
        for (table, declared) in tables {
            let Some(declared) = declared else {
                fallback += 1;
                continue;
            };
            let scanned = match scan_columns(&connection, &scan_query(&schema, &table)) {
                Ok(columns) if !columns.is_empty() => columns,
                _ => {
                    unpreparable += 1;
                    continue;
                }
            };
            compared += 1;
            if declared != scanned {
                mismatches.push(format!("{schema}.{table}: catalog {declared:?}, scan {scanned:?}"));
            }
        }
    }

    println!(
        "catalog parity: {compared} tables compared, {fallback} fallback, {unpreparable} unpreparable, {} mismatches",
        mismatches.len()
    );
    assert!(mismatches.is_empty(), "catalog columns differ from scan columns:\n{}", mismatches.join("\n"));
}
