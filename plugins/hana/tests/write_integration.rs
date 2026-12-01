// Integration test for INSERT and DELETE through a catalog attached with `WRITABLE true`.
//
// Gated on HANA_TEST_URL (read by common::HanaTestConfig::new()); without it the test prints a skip message and
// returns. The catalog's write paths are driven below the engine callbacks (`HanaInsert`, `delete_rows`), as in
// materialize_integration.rs: this test binary does not link a host engine that could LOAD the extension and run
// SQL against an ATTACHed database. The SQL path, including the read-only rejection, is covered by the ATTACH tests
// in integration-tests/test_hana_standalone.py.

mod common;

use hana_scan::{HanaConnection, HanaInsert, delete_rows, execute_hana_statement};
use hdbconnect::HdbValue;

fn exec_hana(con: &str, sql: &str) {
    execute_hana_statement(con, sql, 0).unwrap_or_else(|e| panic!("trex_hana_execute failed for [{sql}]: {e}"));
}

fn try_exec_hana(con: &str, sql: &str) {
    let _ = execute_hana_statement(con, sql, 0);
}

type ItemRow = (i32, Option<String>, String, String);

/// `(ID, NOTE, AMOUNT, CREATED)` of every row ordered by ID, AMOUNT and CREATED as HANA renders them.
fn read_rows(con: &str, schema: &str) -> Vec<ItemRow> {
    let connection = HanaConnection::new(con.to_owned()).expect("HANA connection for read-back");
    let rows = connection
        .query(format!(
            r#"SELECT "ID", "NOTE", TO_VARCHAR("AMOUNT"), TO_VARCHAR("CREATED", 'YYYY-MM-DD')
               FROM "{schema}"."ITEMS" ORDER BY "ID""#
        ))
        .expect("read-back query failed");
    rows.map(|row| {
        let row = row.expect("read-back row");
        let id: i32 = row[0].clone().try_into().expect("ID is an integer");
        let note: Option<String> = row[1].clone().try_into().expect("NOTE is a string or NULL");
        let amount: String = row[2].clone().try_into().expect("AMOUNT is set");
        let created: String = row[3].clone().try_into().expect("CREATED is set");
        (id, note, amount, created)
    })
    .collect()
}

fn item(id: i32, note: Option<&str>, amount: &str, created: &str) -> ItemRow {
    (id, note.map(str::to_owned), amount.to_owned(), created.to_owned())
}

/// Drops the scratch schema however the test ends.
struct ScratchSchema<'a> {
    con: &'a str,
    name: String,
}

impl Drop for ScratchSchema<'_> {
    fn drop(&mut self) {
        try_exec_hana(self.con, &format!("DROP SCHEMA {} CASCADE", self.name));
    }
}

fn row(id: i32, note: Option<&str>, amount: f64, created: &str) -> Vec<HdbValue<'static>> {
    vec![
        HdbValue::INT(id),
        note.map_or(HdbValue::NULL, |n| HdbValue::STRING(n.to_owned())),
        HdbValue::DOUBLE(amount),
        HdbValue::STRING(created.to_owned()),
    ]
}

#[test]
fn insert_and_delete_through_writable_catalog() {
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!(
            "Skipping insert_and_delete_through_writable_catalog: {}",
            config.skip_reason
        );
        return;
    }

    let con = config.connection_url.clone();
    let schema = format!("TREX_WRITE_TEST_{}", std::process::id());
    try_exec_hana(&con, &format!("DROP SCHEMA {schema} CASCADE"));
    exec_hana(&con, &format!("CREATE SCHEMA {schema}"));
    let _scratch = ScratchSchema {
        con: &con,
        name: schema.clone(),
    };
    exec_hana(
        &con,
        &format!(
            "CREATE COLUMN TABLE {schema}.ITEMS (ID INTEGER, NOTE NVARCHAR(50), AMOUNT DECIMAL(10,2), CREATED DATE)"
        ),
    );
    let columns: Vec<String> = ["ID", "NOTE", "AMOUNT", "CREATED"].map(String::from).to_vec();

    let mut insert = HanaInsert::begin(&con, &schema, "ITEMS", &columns).expect("begin INSERT");
    insert
        .append_rows(vec![
            row(1, Some("first"), 1.5, "2024-01-15"),
            row(2, None, 2.25, "2024-01-16"),
            row(3, Some("O'Brien"), 3.0, "2024-01-17"),
        ])
        .expect("append rows");
    insert.commit().expect("commit INSERT");
    assert_eq!(
        read_rows(&con, &schema),
        vec![
            item(1, Some("first"), "1.50", "2024-01-15"),
            item(2, None, "2.25", "2024-01-16"),
            item(3, Some("O'Brien"), "3.00", "2024-01-17"),
        ]
    );

    let mut abandoned = HanaInsert::begin(&con, &schema, "ITEMS", &columns).expect("begin INSERT");
    abandoned
        .append_rows(vec![row(4, Some("rolled back"), 4.0, "2024-01-18")])
        .expect("append row");
    drop(abandoned);
    assert_eq!(read_rows(&con, &schema).len(), 3, "an unfinished INSERT must roll back");

    let deleted = delete_rows(&con, &schema, "ITEMS", r#"("ID" = 2)"#).expect("DELETE");
    assert_eq!(deleted, 1);
    assert_eq!(
        read_rows(&con, &schema),
        vec![
            item(1, Some("first"), "1.50", "2024-01-15"),
            item(3, Some("O'Brien"), "3.00", "2024-01-17"),
        ]
    );
}
