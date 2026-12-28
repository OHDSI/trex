// W2 — HANA routing, SQL wrap, and log sanitization tests.
#![allow(unused_imports)]

use super::*;
use base64::{Engine as _, engine::general_purpose};
use std::cell::Cell;
use serde_json::json;

// ---------- sanitize_log_message ----------

#[test]
fn sanitize_redacts_credentials_in_url() {
    let input = "Connecting to hdbsql://admin:s3cret@db.example.com:30015/SYSTEM";
    let out = sanitize_log_message(input);
    assert_eq!(
        out,
        "Connecting to hdbsql://[REDACTED]@db.example.com:30015/SYSTEM"
    );
}

#[test]
fn sanitize_passthrough_when_no_at_sign() {
    let input = "Connecting to hdbsql://db.example.com:30015/SYSTEM";
    assert_eq!(sanitize_log_message(input), input);
}

#[test]
fn sanitize_passthrough_when_no_scheme() {
    let input = "user:pass@host";
    assert_eq!(sanitize_log_message(input), input);
}

#[test]
fn sanitize_empty_string() {
    assert_eq!(sanitize_log_message(""), "");
}

// ---------- check_database_action ----------

fn b64(v: &serde_json::Value) -> String {
    general_purpose::STANDARD.encode(serde_json::to_string(v).unwrap().as_bytes())
}

#[test]
fn check_db_action_invalid_base64_is_skip() {
    assert!(matches!(
        check_database_action("anydb", "this is not base64!!!"),
        DatabaseAction::Skip
    ));
}

#[test]
fn check_db_action_valid_base64_but_invalid_utf8_is_skip() {
    let bad = general_purpose::STANDARD.encode([0xff, 0xfe, 0xfd]);
    assert!(matches!(check_database_action("x", &bad), DatabaseAction::Skip));
}

#[test]
fn check_db_action_invalid_json_is_skip() {
    let b = general_purpose::STANDARD.encode("not json");
    assert!(matches!(check_database_action("x", &b), DatabaseAction::Skip));
}

#[test]
fn check_db_action_non_array_json_is_skip() {
    let b = general_purpose::STANDARD.encode(r#"{"id":"x","dialect":"duckdb"}"#);
    assert!(matches!(check_database_action("x", &b), DatabaseAction::Skip));
}

#[test]
fn check_db_action_no_matching_id_is_skip() {
    let payload = json!([{"id": "other", "dialect": "duckdb"}]);
    assert!(matches!(check_database_action("target", &b64(&payload)), DatabaseAction::Skip));
}

#[test]
fn check_db_action_matching_duckdb_is_set_database() {
    let payload = json!([{"id": "mydb", "dialect": "duckdb"}]);
    assert!(matches!(
        check_database_action("mydb", &b64(&payload)),
        DatabaseAction::SetDatabase
    ));
}

#[test]
fn check_db_action_matching_hana_admin_returns_creds() {
    let payload = json!([{
        "id": "myhana",
        "dialect": "hana",
        "host": "hana.example.com",
        "port": 30015,
        "name": "HXE",
        "credentials": [
            {"userScope": "User", "username": "u1", "password": "p1"},
            {"userScope": "Admin", "username": "admin", "password": "secret"},
        ],
    }]);
    match check_database_action("myhana", &b64(&payload)) {
        DatabaseAction::UseHana(c) => {
            assert_eq!(c.host, "hana.example.com");
            assert_eq!(c.port, 30015);
            assert_eq!(c.name, "HXE");
            assert_eq!(c.username, "admin");
            assert_eq!(c.password, "secret");
        }
        other => panic!("expected UseHana, got {other:?}"),
    }
}

#[test]
fn check_db_action_hana_missing_host_port_name_is_skip() {
    let payload = json!([{
        "id": "h",
        "dialect": "hana",
        // host/port/name omitted
        "credentials": [{"userScope": "Admin", "username": "u", "password": "p"}],
    }]);
    assert!(matches!(check_database_action("h", &b64(&payload)), DatabaseAction::Skip));
}

#[test]
fn check_db_action_hana_no_admin_scope_is_skip() {
    let payload = json!([{
        "id": "h",
        "dialect": "hana",
        "host": "host", "port": 30015, "name": "n",
        "credentials": [{"userScope": "User", "username": "u", "password": "p"}],
    }]);
    assert!(matches!(check_database_action("h", &b64(&payload)), DatabaseAction::Skip));
}

#[test]
fn check_db_action_hana_admin_missing_password_is_skip() {
    let payload = json!([{
        "id": "h",
        "dialect": "hana",
        "host": "host", "port": 30015, "name": "n",
        "credentials": [{"userScope": "Admin", "username": "u"}],
    }]);
    assert!(matches!(check_database_action("h", &b64(&payload)), DatabaseAction::Skip));
}

// ---------- get_hana_credentials_if_available ----------
// These interact with the singleton ServerRegistry, so each test uses a
// unique host:port to avoid colliding with other tests in the binary.

#[test]
fn get_hana_creds_none_when_database_is_none() {
    assert!(get_hana_credentials_if_available(&None, "127.0.0.1", 1).is_none());
}

#[test]
fn get_hana_creds_none_when_no_server_registered() {
    // Singleton has no entry for this host:port → registry lookup is None.
    let port = super::common::free_port();
    assert!(get_hana_credentials_if_available(&Some("x".to_string()), "127.0.0.1", port).is_none());
}

#[test]
fn get_hana_creds_none_for_non_hana_dialect() {
    let payload = json!([{"id": "mydb", "dialect": "duckdb"}]);
    let (_port, _guard) = super::common::start_test_server(Some("test-pw"), &b64(&payload));
    let got = get_hana_credentials_if_available(
        &Some("mydb".to_string()),
        &_guard.host,
        _guard.port,
    );
    assert!(got.is_none());
}

#[test]
fn get_hana_creds_some_for_hana_admin() {
    let payload = json!([{
        "id": "myhana",
        "dialect": "hana",
        "host": "h", "port": 30015, "name": "n",
        "credentials": [{"userScope": "Admin", "username": "u", "password": "p"}],
    }]);
    let (_port, _guard) = super::common::start_test_server(Some("test-pw"), &b64(&payload));
    let got = get_hana_credentials_if_available(
        &Some("myhana".to_string()),
        &_guard.host,
        _guard.port,
    )
    .expect("hana creds");
    assert_eq!(got.username, "u");
    assert_eq!(got.password, "p");
}

// ---------- wrap_query_for_hana ----------

fn sample_creds() -> HanaCredentials {
    HanaCredentials {
        host: "host".to_string(),
        port: 30015,
        name: "DB".to_string(),
        username: "u".to_string(),
        password: "p".to_string(),
    }
}

#[test]
fn wrap_query_select_uses_hana_scan() {
    let q = "SELECT 1";
    let out = wrap_query_for_hana(q, &sample_creds(), 0);
    assert!(out.starts_with("SELECT * FROM trex_hana_scan("), "got {out:?}");
    assert!(out.contains("'SELECT 1'"));
    assert!(out.contains("hdbsql://u:p@host:30015/DB"));
    assert!(out.contains("session_id => '0'"), "got {out:?}");
}

#[test]
fn wrap_query_embeds_session_id() {
    // Read path: session_id is a NAMED arg (table functions can't overload by
    // arity). Write path: session_id is the positional 3rd arg.
    let read = wrap_query_for_hana("SELECT 1", &sample_creds(), 42);
    assert!(read.starts_with("SELECT * FROM trex_hana_scan("), "got {read:?}");
    assert!(read.contains("session_id => '42'"), "got {read:?}");

    let write = wrap_query_for_hana("INSERT INTO t VALUES (1)", &sample_creds(), 42);
    assert!(write.starts_with("SELECT trex_hana_execute("), "got {write:?}");
    assert!(write.ends_with(", '42')"), "got {write:?}");
}

#[test]
fn wrap_query_with_cte_uses_hana_scan() {
    let q = "WITH cte AS (SELECT 1) SELECT * FROM cte";
    let out = wrap_query_for_hana(q, &sample_creds(), 0);
    assert!(out.starts_with("SELECT * FROM trex_hana_scan("), "got {out:?}");
}

#[test]
fn wrap_query_lowercase_select_with_case_insensitive() {
    let q = "select 1";
    let out = wrap_query_for_hana(q, &sample_creds(), 0);
    assert!(out.starts_with("SELECT * FROM trex_hana_scan("));
    let q2 = "with cte as (select 1) select * from cte";
    let out2 = wrap_query_for_hana(q2, &sample_creds(), 0);
    assert!(out2.starts_with("SELECT * FROM trex_hana_scan("));
}

#[test]
fn wrap_query_dml_uses_hana_execute() {
    let q = "INSERT INTO t VALUES (1)";
    let out = wrap_query_for_hana(q, &sample_creds(), 0);
    assert!(out.starts_with("SELECT trex_hana_execute("), "got {out:?}");
    let q2 = "UPDATE t SET a = 1";
    let out2 = wrap_query_for_hana(q2, &sample_creds(), 0);
    assert!(out2.starts_with("SELECT trex_hana_execute("));
    let q3 = "DELETE FROM t";
    let out3 = wrap_query_for_hana(q3, &sample_creds(), 0);
    assert!(out3.starts_with("SELECT trex_hana_execute("));
}

#[test]
fn hana_session_variable_set_is_wrapped_as_execute_with_session_id() {
    // `SET '<NAME>' = '<value>'` is HANA's session-variable assignment. It must be
    // forwarded on the session's pinned connection, not run on local DuckDB, so a
    // later statement on the same session can read it back with SESSION_CONTEXT.
    let wrapped = wrap_query_for_hana("SET 'APPLICATION' = 'd2e-WIZARD_x'", &sample_creds(), 4242);
    assert!(
        wrapped.starts_with("SELECT trex_hana_execute("),
        "session-variable SET must use the write wrap: {wrapped:?}"
    );
    assert!(
        wrapped.contains("SET ''APPLICATION'' = ''d2e-WIZARD_x''"),
        "the statement must be forwarded verbatim with quotes doubled: {wrapped:?}"
    );
    assert!(wrapped.ends_with(", '4242')"), "must carry the session id: {wrapped:?}");
}

#[test]
fn wrap_query_dml_passes_url_before_sql() {
    // trex_hana_execute(connection_url, sql): the URL argument must come
    // first, the statement second. Regression guard for the arg-order bug.
    let q = "INSERT INTO t VALUES (1)";
    let out = wrap_query_for_hana(q, &sample_creds(), 0);
    let url_pos = out.find("hdbsql://").expect("url present");
    let sql_pos = out.find("INSERT INTO t").expect("sql present");
    assert!(url_pos < sql_pos, "url must precede sql, got {out:?}");
    assert!(
        out.starts_with("SELECT trex_hana_execute('hdbsql://"),
        "got {out:?}"
    );
}

#[test]
fn wrap_query_doubles_single_quotes_in_query() {
    let q = "SELECT 'it''s'";
    let out = wrap_query_for_hana(q, &sample_creds(), 0);
    // Inside the wrapped SQL string literal, every ' is doubled. The
    // original `''` becomes `''''`, plus surrounding doubles for the
    // outer quotes (`'` → `''`).
    assert!(out.contains("''it''''s''"), "got {out:?}");
}

#[test]
fn wrap_query_doubles_quotes_in_credentials() {
    let creds = HanaCredentials {
        host: "ho'st".to_string(),
        port: 1,
        name: "n'a'me".to_string(),
        username: "us'er".to_string(),
        password: "pa'ss".to_string(),
    };
    let out = wrap_query_for_hana("SELECT 1", &creds, 0);
    // Username, password, host, name all get single-quote doubling.
    assert!(out.contains("us''er"), "username quoting failed: {out}");
    assert!(out.contains("pa''ss"), "password quoting failed: {out}");
    assert!(out.contains("ho''st"), "host quoting failed: {out}");
    assert!(out.contains("n''a''me"), "name quoting failed: {out}");
}

// ---------- execute_with_fallback ----------

#[test]
fn execute_with_fallback_returns_primary_on_success() {
    let calls = Cell::new(0usize);
    let primary = "PRIMARY";
    let fallback = Some("FB");
    let r: Result<String, duckdb::Error> = execute_with_fallback(primary, fallback, |q| {
        calls.set(calls.get() + 1);
        Ok(q.to_string())
    });
    assert_eq!(r.unwrap(), "PRIMARY");
    assert_eq!(calls.get(), 1);
}

#[test]
fn execute_with_fallback_returns_error_when_fallback_none() {
    let calls = Cell::new(0usize);
    let r: Result<String, duckdb::Error> = execute_with_fallback("PRIMARY", None, |_q| {
        calls.set(calls.get() + 1);
        Err(duckdb::Error::QueryReturnedNoRows)
    });
    assert!(r.is_err());
    assert_eq!(calls.get(), 1);
}

#[test]
fn execute_with_fallback_uses_fallback_on_primary_error() {
    let calls = Cell::new(0usize);
    let r: Result<String, duckdb::Error> = execute_with_fallback("PRIMARY", Some("FB"), |q| {
        calls.set(calls.get() + 1);
        if q == "PRIMARY" {
            Err(duckdb::Error::QueryReturnedNoRows)
        } else {
            Ok(q.to_string())
        }
    });
    assert_eq!(r.unwrap(), "FB");
    assert_eq!(calls.get(), 2);
}

// ---------- read detection past leading comments ----------

#[test]
fn wrap_query_behind_leading_comment_still_uses_scan() {
    // Regression: SqlRender (OHDSI DQD/DC) prefixes every statement with a
    // `/* ... */` header. The read-vs-write detection must skip leading
    // comments/whitespace, or the SELECT is misrouted to the write path
    // (trex_hana_execute) and never runs on HANA as a scan.
    let block = "/*********\nMEASURE\n*********/\nSELECT 1";
    assert!(
        wrap_query_for_hana(block, &sample_creds(), 0).starts_with("SELECT * FROM trex_hana_scan("),
        "block-comment-prefixed read must wrap as scan"
    );
    let line = "-- header\nSELECT 1";
    assert!(
        wrap_query_for_hana(line, &sample_creds(), 0).starts_with("SELECT * FROM trex_hana_scan("),
        "line-comment-prefixed read must wrap as scan"
    );
    let ws = "   \n\t SELECT 1";
    assert!(
        wrap_query_for_hana(ws, &sample_creds(), 0).starts_with("SELECT * FROM trex_hana_scan(")
    );
}

#[test]
fn strip_leading_sql_noise_skips_comments_and_whitespace() {
    assert_eq!(strip_leading_sql_noise("/* c */ SELECT 1"), "SELECT 1");
    assert_eq!(strip_leading_sql_noise("-- c\nSELECT 1"), "SELECT 1");
    assert_eq!(strip_leading_sql_noise("   \n SELECT 1"), "SELECT 1");
    assert_eq!(strip_leading_sql_noise("/* a */ -- b\n\tSELECT 1"), "SELECT 1");
    assert_eq!(strip_leading_sql_noise("SELECT 1"), "SELECT 1");
}

// ---------- is_local_session_statement (run on DuckDB, never wrap to HANA) ----------

#[test]
fn local_session_statements_detected() {
    // Drivers emit BEGIN on connect; Achilles issues SET memory_limit. These
    // must run on the local DuckDB session, never ship to HANA.
    for sql in [
        "BEGIN",
        "begin",
        "BEGIN;",
        "START TRANSACTION",
        "COMMIT",
        "ROLLBACK",
        "ABORT",
        "SET memory_limit = '15GB'",
        "SET search_path TO demo",
        "RESET ALL",
        "SHOW tables",
        "PRAGMA database_list",
        "USE demo_hana",
        "/* hdr */ BEGIN",
        "  \n rollback",
    ] {
        assert!(is_local_session_statement(sql), "should be local: {sql:?}");
    }
}

#[test]
fn data_statements_are_not_local_session() {
    for sql in [
        "SELECT 1",
        "SELECT * FROM CDM.PERSON",
        "WITH x AS (SELECT 1) SELECT * FROM x",
        "INSERT INTO t VALUES (1)",
        "CREATE TABLE t (a INT)",
        "UPDATE t SET a = 1",
        "DELETE FROM t",
        "SETOF integer",
        "USER_TABLE",
        "",
    ] {
        assert!(!is_local_session_statement(sql), "should NOT be local: {sql:?}");
    }
}

// ---------- read fallback only for metadata, never masking real reads/writes ----------

#[test]
fn is_metadata_query_detection() {
    assert!(is_metadata_query("SELECT * FROM pg_catalog.pg_class"));
    assert!(is_metadata_query("select relname from pg_class"));
    assert!(is_metadata_query("SELECT * FROM information_schema.tables"));
    assert!(!is_metadata_query("SELECT * FROM CDM.PERSON"));
    assert!(!is_metadata_query("SELECT COUNT(*) FROM condition_occurrence"));
}

#[test]
fn is_metadata_query_ignores_literals_and_comments() {
    assert!(!is_metadata_query("SELECT * FROM t WHERE a = 'pg_catalog'"));
    assert!(!is_metadata_query("SELECT * FROM t -- information_schema"));
    assert!(!is_metadata_query("/* pg_class */ SELECT * FROM t"));
    assert!(!is_metadata_query("SELECT * FROM t WHERE a = 'it''s pg_type'"));
    assert!(is_metadata_query("SELECT * FROM \"PG_CATALOG\".\"PG_CLASS\""));
    assert!(is_metadata_query("SELECT * FROM duckdb_databases()"));
}

#[test]
fn is_probe_query_accepts_only_selects_without_a_table() {
    for sql in [
        "SELECT 1",
        "select version();",
        "/* ping */ SELECT 'from' AS a",
        "SELECT current_schema(), current_database()",
        "SELECT(1)",
    ] {
        assert!(is_probe_query(sql), "{sql:?}");
    }
    for sql in [
        "SELECT * FROM CDM.PERSON",
        "SELECT 1\nFROM\nDUMMY",
        "SELECT (SELECT count(*) from t)",
        "WITH a AS (SELECT 1) SELECT * FROM a",
        "INSERT INTO t VALUES (1)",
        "",
    ] {
        assert!(!is_probe_query(sql), "{sql:?}");
    }
}

#[test]
fn a_failed_probe_reports_the_hana_error() {
    let run = |local_ok: bool| -> Result<(), String> {
        execute_with_fallback(
            "SELECT * FROM trex_hana_scan('SELECT f()', 'url')",
            Some("SELECT f()"),
            |q| match (q.contains("trex_hana_scan"), local_ok) {
                (true, _) => Err("hana".to_string()),
                (false, true) => Ok(()),
                (false, false) => Err("local".to_string()),
            },
        )
    };
    assert_eq!(run(true), Ok(()));
    assert_eq!(run(false), Err("hana".to_string()));
}

// Engine stand-in: any wrapped HANA query fails; the raw fallback succeeds.
fn fallback_outcome(primary: &str, fallback: Option<&str>) -> (bool, usize) {
    let calls = Cell::new(0usize);
    let res: Result<(), duckdb::Error> = execute_with_fallback(primary, fallback, |q| {
        calls.set(calls.get() + 1);
        if q.contains("trex_hana_scan") || q.contains("trex_hana_execute") {
            Err(duckdb::Error::QueryReturnedNoRows)
        } else {
            Ok(())
        }
    });
    (res.is_ok(), calls.get())
}

#[test]
fn fallback_only_for_metadata_reads_not_real_reads() {
    // Failed real-table read must propagate the HANA error, not mask it.
    let (ok, calls) = fallback_outcome(
        "SELECT * FROM trex_hana_scan('SELECT * FROM CDM.PERSON', 'url')",
        Some("SELECT * FROM CDM.PERSON"),
    );
    assert!(!ok, "real read must surface the HANA error");
    assert_eq!(calls, 1, "real read must not retry on raw DuckDB");

    // Failed metadata read MAY fall back to raw DuckDB (which can answer it).
    let (ok, calls) = fallback_outcome(
        "SELECT * FROM trex_hana_scan('SELECT * FROM pg_catalog.pg_class', 'url')",
        Some("SELECT * FROM pg_catalog.pg_class"),
    );
    assert!(ok, "metadata read should fall back and succeed");
    assert_eq!(calls, 2, "metadata read should retry on raw DuckDB");
}

#[test]
fn fallback_never_masks_hana_writes() {
    let (ok, calls) = fallback_outcome(
        "SELECT trex_hana_execute('url', 'CREATE TABLE t AS SELECT 1')",
        Some("CREATE TABLE t AS SELECT 1"),
    );
    assert!(!ok, "write failure must propagate");
    assert_eq!(calls, 1, "write must not retry on raw DuckDB");
}
