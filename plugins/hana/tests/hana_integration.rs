use hana_scan::{
    validate_hana_connection, parse_hana_url, HanaConnection
};

mod common;

#[test]
fn test_hana_connection_basic() {
    common::setup();
    let config = common::HanaTestConfig::new();

    if config.should_skip {
        println!("Skipping test_hana_connection_basic: {}", config.skip_reason);
        return;
    }

    let result = validate_hana_connection(&config.connection_url);

    match result {
        Ok(_) => {
            println!("✓ HANA connection validation passed");
        }
        Err(e) => {
            println!("✗ HANA connection validation failed: {}", e);
            // Don't fail the test if HANA server is not available
            if !common::is_hana_available(&config.connection_url) {
                println!("Skipping test due to HANA server unavailability");
                return;
            }
            panic!("Connection validation failed: {}", e);
        }
    }
}

#[test]
fn test_hana_url_parsing() {
    common::setup();
    let config = common::HanaTestConfig::new();

    if config.should_skip {
        println!("Skipping test_hana_url_parsing: {}", config.skip_reason);
        return;
    }

    let result = parse_hana_url(&config.connection_url);

    match result {
        Ok((user, _password, host, port, database)) => {
            println!("✓ HANA URL parsing successful:");
            println!("  User: {}", user);
            println!("  Host: {}", host);
            println!("  Port: {}", port);
            println!("  Database: {}", database);

            assert!(!user.is_empty(), "User should not be empty");
            assert!(!host.is_empty(), "Host should not be empty");
            assert!(port > 0, "Port should be positive");
            assert!(!database.is_empty(), "Database should not be empty");
        }
        Err(e) => {
            panic!("URL parsing failed: {}", e);
        }
    }
}

#[test]
fn test_hana_simple_query() {
    common::setup();
    let config = common::HanaTestConfig::new();

    if config.should_skip {
        println!("Skipping test_hana_simple_query: {}", config.skip_reason);
        return;
    }

    let query = "SELECT 'Hello HANA' AS greeting FROM DUMMY";

    let connection_result = HanaConnection::new(config.connection_url.clone());

    match connection_result {
        Ok(connection) => {
            println!("✓ HANA connection established");

            let query_result = connection.query(query);

            match query_result {
                Ok(result_set) => {
                    println!("✓ Query executed successfully");

                    let mut count = 0;
                    for row_result in result_set {
                        match row_result {
                            Ok(_row) => {
                                count += 1;
                                println!("  Found row #{}", count);
                            }
                            Err(e) => {
                                println!("✗ Error reading row: {}", e);
                            }
                        }
                    }

                    println!("  Total rows: {}", count);
                    assert!(count > 0, "Should get at least one result from DUMMY table");
                }
                Err(e) => {
                    println!("✗ Query execution failed: {}", e);
                    panic!("Query failed: {}", e);
                }
            }
        }
        Err(e) => {
            println!("✗ HANA connection failed: {}", e);
            if !common::is_hana_available(&config.connection_url) {
                println!("Skipping test due to HANA server unavailability");
                return;
            }
            panic!("Connection failed: {}", e);
        }
    }
}

#[test]
fn test_hana_system_tables_query() {
    common::setup();
    let config = common::HanaTestConfig::new();

    if config.should_skip {
        println!("Skipping test_hana_system_tables_query: {}", config.skip_reason);
        return;
    }

    let query = "SELECT SCHEMA_NAME, TABLE_NAME FROM SYS.TABLES WHERE SCHEMA_NAME = 'SYS' AND TABLE_NAME = 'DUMMY'";

    let connection_result = HanaConnection::new(config.connection_url.clone());

    match connection_result {
        Ok(connection) => {
            println!("✓ HANA connection established for system tables test");

            let query_result = connection.query(query);

            match query_result {
                Ok(result_set) => {
                    println!("✓ System tables query executed successfully");

                    let mut count = 0;
                    for row_result in result_set {
                        match row_result {
                            Ok(_row) => {
                                count += 1;
                                println!("  Found system table row #{}", count);
                            }
                            Err(e) => {
                                println!("✗ Error reading system table row: {}", e);
                            }
                        }
                    }

                    println!("  Total system table rows: {}", count);
                    assert!(count > 0, "Should find SYS.DUMMY table");
                }
                Err(e) => {
                    println!("✗ System tables query failed: {}", e);
                    panic!("System query failed: {}", e);
                }
            }
        }
        Err(e) => {
            println!("✗ HANA connection failed: {}", e);
            if !common::is_hana_available(&config.connection_url) {
                println!("Skipping test due to HANA server unavailability");
                return;
            }
            panic!("Connection failed: {}", e);
        }
    }
}

#[test]
fn test_hana_multi_column_with_datetime_functions() {
    common::setup();
    let config = common::HanaTestConfig::new();

    if config.should_skip {
        println!("Skipping test_hana_multi_column_with_datetime_functions: {}", config.skip_reason);
        return;
    }

    // Regression: queries with NOW()/CURRENT_TIMESTAMP must return all columns
    let query = "SELECT 'Alice' AS name, 42 AS age, CURRENT_TIMESTAMP AS ts FROM DUMMY";

    let connection_result = HanaConnection::new(config.connection_url.clone());

    match connection_result {
        Ok(connection) => {
            println!("✓ HANA connection established");

            // Detect schema via the same subquery approach used by the extension
            let schema_query = format!("SELECT * FROM ({}) AS subquery LIMIT 1", query);
            let query_result = connection.query(&schema_query);

            match query_result {
                Ok(result_set) => {
                    let metadata = result_set.metadata();
                    let column_count = metadata.len();
                    println!("  Column count: {}", column_count);
                    for field in metadata.iter() {
                        println!("    {} ({:?})", field.displayname(), field.type_id());
                    }
                    assert_eq!(
                        column_count, 3,
                        "Query with datetime functions must return all 3 columns, got {}",
                        column_count
                    );
                }
                Err(e) => {
                    panic!("Schema detection query failed: {}", e);
                }
            }
        }
        Err(e) => {
            println!("✗ HANA connection failed: {}", e);
            if !common::is_hana_available(&config.connection_url) {
                println!("Skipping test due to HANA server unavailability");
                return;
            }
            panic!("Connection failed: {}", e);
        }
    }
}

#[test]
fn test_hana_multi_column_values() {
    common::setup();
    let config = common::HanaTestConfig::new();

    if config.should_skip {
        println!("Skipping test_hana_multi_column_values: {}", config.skip_reason);
        return;
    }

    let query = "SELECT 'hello' AS col_a, 123 AS col_b, 'world' AS col_c FROM DUMMY";

    let connection_result = HanaConnection::new(config.connection_url.clone());

    match connection_result {
        Ok(connection) => {
            println!("✓ HANA connection established");

            let query_result = connection.query(query);

            match query_result {
                Ok(result_set) => {
                    let metadata = result_set.metadata();
                    let column_count = metadata.len();
                    assert_eq!(column_count, 3, "Should return 3 columns");

                    let mut row_count = 0;
                    for row_result in result_set {
                        match row_result {
                            Ok(row) => {
                                row_count += 1;
                                assert_eq!(row.len(), 3, "Each row should have 3 columns");
                                println!("  Row: {:?}", row);
                            }
                            Err(e) => {
                                panic!("Error reading row: {}", e);
                            }
                        }
                    }
                    assert!(row_count > 0, "Should have at least one row");
                }
                Err(e) => {
                    panic!("Query failed: {}", e);
                }
            }
        }
        Err(e) => {
            println!("✗ HANA connection failed: {}", e);
            if !common::is_hana_available(&config.connection_url) {
                println!("Skipping test due to HANA server unavailability");
                return;
            }
            panic!("Connection failed: {}", e);
        }
    }
}

#[test]
fn test_hana_error_handling() {
    common::setup();
    let config = common::HanaTestConfig::new();

    if config.should_skip {
        println!("Skipping test_hana_error_handling: {}", config.skip_reason);
        return;
    }

    let invalid_query = "SELECT * FROM non_existent_table_12345";

    let connection_result = HanaConnection::new(config.connection_url.clone());

    match connection_result {
        Ok(connection) => {
            println!("✓ HANA connection established for error handling test");

            let query_result = connection.query(invalid_query);

            match query_result {
                Ok(_result_set) => {
                    panic!("Expected query to fail, but it succeeded");
                }
                Err(e) => {
                    println!("✓ Error handling working correctly: {}", e);
                    assert!(!e.to_string().is_empty(), "Error message should not be empty");
                }
            }
        }
        Err(e) => {
            println!("✗ HANA connection failed: {}", e);
            if !common::is_hana_available(&config.connection_url) {
                println!("Skipping test due to HANA server unavailability");
                return;
            }
            panic!("Connection failed: {}", e);
        }
    }
}

/// Run a write/DDL statement, tolerating hdbconnect 0.31's
/// "affected-row-count > 0, expected a single Success" non-error
/// (the same quirk handled in hana_execute.rs).
fn run_write(conn: &HanaConnection, sql: &str) -> Result<(), String> {
    let mut prepared = conn.prepare(sql).map_err(|e| e.to_string())?;
    match prepared.execute(&()) {
        Ok(_) => Ok(()),
        Err(e) => {
            let m = e.to_string();
            if m.contains("affected-row-count") && m.contains("expected a single Success") {
                Ok(())
            } else {
                Err(m)
            }
        }
    }
}

fn count_rows(conn: &HanaConnection, sql: &str) -> Result<usize, String> {
    let rs = conn.query(sql).map_err(|e| e.to_string())?;
    let mut n = 0usize;
    for row in rs {
        row.map_err(|e| e.to_string())?;
        n += 1;
    }
    Ok(n)
}

#[test]
fn test_hana_anonymous_block_executes_whole() {
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping: {}", config.skip_reason);
        return;
    }
    let conn = HanaConnection::new(config.connection_url.clone()).expect("connect");
    // The shape SqlRender's hana dialect emits for DROP TABLE IF EXISTS:
    // a `DO BEGIN … ; … ; END;` block whose inner `;` must NOT be split.
    let block = "DO BEGIN IF EXISTS (SELECT * FROM (SELECT SCHEMA_NAME || '.' || TABLE_NAME \
                 AS combined_name, SCHEMA_NAME, TABLE_NAME FROM TABLES) \
                 WHERE combined_name=UPPER('ZZZ_NOPE.zzz_nope')) \
                 THEN DROP TABLE ZZZ_NOPE.zzz_nope; END IF; END;";
    run_write(&conn, block).expect("HANA must accept the whole anonymous block");
}

#[test]
fn test_hana_permanent_table_persists_across_connections() {
    // Phase 2B premise: permanent scratch tables survive the passthrough's
    // fresh-connection-per-statement model (each statement = new HANA session).
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping: {}", config.skip_reason);
        return;
    }
    let url = config.connection_url.clone();
    // Unique schema per process so concurrent CI runners on a shared HANA don't collide.
    let schema = format!("ZZZ_ACH_IT_{}", std::process::id());
    let c1 = HanaConnection::new(url.clone()).expect("conn1");
    let _ = run_write(&c1, &format!("DROP SCHEMA {} CASCADE", schema)); // best-effort pre-clean
    run_write(&c1, &format!("CREATE SCHEMA {}", schema)).expect("create schema");
    run_write(&c1, &format!("CREATE TABLE {}.t (id INTEGER)", schema)).expect("create table");
    run_write(&c1, &format!("INSERT INTO {}.t VALUES (1)", schema)).expect("insert");
    drop(c1);

    let c2 = HanaConnection::new(url.clone()).expect("conn2"); // separate HANA session
    let n = count_rows(&c2, &format!("SELECT id FROM {}.t", schema)).expect("select");
    assert_eq!(n, 1, "permanent table must be visible from a separate connection");

    let _ = run_write(&c2, &format!("DROP SCHEMA {} CASCADE", schema)); // cleanup
}

#[test]
fn test_hana_local_temp_table_lost_across_connections() {
    // Root cause of Gap 2, at the HANA level: a LOCAL TEMPORARY TABLE created on
    // one connection is invisible to another — which is exactly why temp tables
    // cannot be used through the per-statement passthrough.
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping: {}", config.skip_reason);
        return;
    }
    let url = config.connection_url.clone();
    let c1 = HanaConnection::new(url.clone()).expect("conn1");
    run_write(&c1, "CREATE LOCAL TEMPORARY TABLE #zz_it (id INTEGER)").expect("create temp");
    run_write(&c1, "INSERT INTO #zz_it VALUES (1)").expect("insert temp");
    assert_eq!(count_rows(&c1, "SELECT id FROM #zz_it").unwrap(), 1, "visible on its own session");

    let c2 = HanaConnection::new(url.clone()).expect("conn2");
    let res = count_rows(&c2, "SELECT id FROM #zz_it");
    assert!(res.is_err(), "temp table must NOT be visible from a separate connection, got {res:?}");
}

#[test]
fn test_hana_temp_table_persists_within_session() {
    // Session affinity: reusing the same session_id returns the same pooled HANA
    // connection, so a LOCAL TEMPORARY TABLE created via one handle is visible
    // through another handle for the same session.
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping: {}", config.skip_reason);
        return;
    }
    let url = config.connection_url.clone();
    let session_id: u64 = 900_000 + std::process::id() as u64;

    hana_scan::hana_session_pool::evict(session_id);
    let c1 = hana_scan::hana_session_pool::get_or_create(session_id, &url).expect("conn1");
    let _ = run_write(&c1, "DROP TABLE #sess_probe"); // best-effort pre-clean
    run_write(&c1, "CREATE LOCAL TEMPORARY TABLE #sess_probe (id INTEGER)").expect("create temp");
    run_write(&c1, "INSERT INTO #sess_probe VALUES (7)").expect("insert temp");

    let c2 = hana_scan::hana_session_pool::get_or_create(session_id, &url).expect("conn2");
    let n = count_rows(&c2, "SELECT id FROM #sess_probe")
        .expect("#temp table must persist across get_or_create in same session");
    assert_eq!(n, 1, "#temp table must persist across get_or_create in same session");

    hana_scan::hana_session_pool::evict(session_id);
}

#[test]
fn test_hana_temp_table_absent_without_session() {
    // session_id 0 => a fresh connection (new HANA session) each call => the
    // LOCAL TEMPORARY TABLE created on the first handle is not visible on the second.
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping: {}", config.skip_reason);
        return;
    }
    let url = config.connection_url.clone();

    let a = hana_scan::hana_session_pool::get_or_create(0, &url).expect("conn a");
    run_write(&a, "CREATE LOCAL TEMPORARY TABLE #nosess (id INTEGER)").expect("create temp");

    let b = hana_scan::hana_session_pool::get_or_create(0, &url).expect("conn b");
    let res = count_rows(&b, "SELECT id FROM #nosess");
    assert!(res.is_err(), "fresh (session 0) connection must not see the prior #temp, got {res:?}");
}

#[test]
fn test_hana_scan_reads_session_temp_table() {
    // trex_hana_scan runs its schema probe (bind) and its data pull (init) on the
    // same pooled connection for a session. This exercises that pooled reuse: a
    // #temp created on the session's connection is visible to a second pooled
    // handle for the same session, mirroring what bind+init rely on.
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping: {}", config.skip_reason);
        return;
    }
    let url = config.connection_url.clone();
    let session_id: u64 = 910_000 + std::process::id() as u64;
    hana_scan::hana_session_pool::evict(session_id);

    let c = hana_scan::hana_session_pool::get_or_create(session_id, &url).expect("conn");
    let _ = run_write(&c, "DROP TABLE #scan_probe"); // best-effort pre-clean
    run_write(&c, "CREATE LOCAL TEMPORARY TABLE #scan_probe (id INTEGER)").expect("create temp");
    run_write(&c, "INSERT INTO #scan_probe VALUES (1)").expect("insert 1");
    run_write(&c, "INSERT INTO #scan_probe VALUES (2)").expect("insert 2");

    let c2 = hana_scan::hana_session_pool::get_or_create(session_id, &url).expect("conn2");
    let n = count_rows(&c2, "SELECT id FROM #scan_probe")
        .expect("#temp must be visible to a second pooled handle for the same session");
    assert_eq!(n, 2, "trex_hana_scan's bind+init must see the session's #temp rows");

    hana_scan::hana_session_pool::evict(session_id);
}

#[test]
fn test_evict_drops_session_temp_tables() {
    // trex_hana_evict_session (via the pool's evict) closes the session's HANA
    // connection. After eviction a fresh get_or_create opens a new HANA session,
    // so the prior LOCAL TEMPORARY TABLE is gone.
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping: {}", config.skip_reason);
        return;
    }
    let url = config.connection_url.clone();
    let session_id: u64 = 920_000 + std::process::id() as u64;
    hana_scan::hana_session_pool::evict(session_id);

    let c = hana_scan::hana_session_pool::get_or_create(session_id, &url).expect("conn");
    let _ = run_write(&c, "DROP TABLE #evict_probe"); // best-effort pre-clean
    run_write(&c, "CREATE LOCAL TEMPORARY TABLE #evict_probe (id INTEGER)").expect("create temp");
    let removed = hana_scan::hana_session_pool::evict(session_id);
    assert_eq!(removed, 1, "the session's pooled connection must be evicted");

    let c2 = hana_scan::hana_session_pool::get_or_create(session_id, &url).expect("conn2");
    let res = count_rows(&c2, "SELECT id FROM #evict_probe");
    assert!(res.is_err(), "after eviction a new HANA session must not see the #temp, got {res:?}");

    hana_scan::hana_session_pool::evict(session_id);
}

/// HANA rejects a wrong password: neither that password nor the right one appears in the error, from any of the
/// extension's ways to connect.
#[test]
fn test_rejected_login_error_never_carries_a_password() {
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping test_rejected_login_error_never_carries_a_password: {}", config.skip_reason);
        return;
    }
    let (_user, password, _host, _port, _database) = parse_hana_url(&config.connection_url).expect("parse url");
    let wrong = "Wrong_pw_never_in_errors_5c1e";
    let url = config.connection_url.replacen(&format!(":{password}@"), &format!(":{wrong}@"), 1);
    assert_ne!(url, config.connection_url, "the test URL must carry its password as user:password@");
    let redact = |m: &str| m.replace(wrong, "<wrong>").replace(password.as_str(), "<password>");
    let direct = HanaConnection::new(url.clone()).err().expect("a wrong password must be rejected");
    let safe = hana_scan::safe_hana_connect(url.clone()).err().expect("a wrong password must be rejected");
    let pooled = hana_scan::hana_session_pool::get_or_create(4343, &url).err().expect("a wrong password must be rejected");
    for message in [
        direct.to_string(),
        format!("{direct:?}"),
        safe.to_string(),
        format!("{safe:?}"),
        pooled.to_string(),
        format!("{pooled:?}"),
    ] {
        assert!(!message.contains(wrong) && !message.contains(password.as_str()), "{}", redact(&message));
    }
}

/// The scan's bind probes with `LIMIT 0`: the column metadata must come back although no row does.
#[test]
fn test_scan_columns_of_an_empty_result() {
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping test_scan_columns_of_an_empty_result: {}", config.skip_reason);
        return;
    }
    let connection = HanaConnection::new(config.connection_url.clone()).expect("connect to HANA");
    let columns = hana_scan::catalog_parity::scan_columns(
        &connection,
        "SELECT COUNT(*) AS N, MAX('x') AS S FROM DUMMY WHERE 1 = 0",
    )
    .expect("probe columns");
    let names: Vec<&str> = columns.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["N", "S"]);
}

/// The row counts the attached catalog gives the optimizer: one per table of the schema, read from `SYS.M_TABLES`,
/// none for a view; read with the columns by `load_schema`.
#[test]
fn test_row_counts_of_a_schema() {
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping test_row_counts_of_a_schema: {}", config.skip_reason);
        return;
    }
    let connection = HanaConnection::new(config.connection_url.clone()).expect("connect to HANA");
    let schema = format!("ZZZ_ROWCOUNT_IT_{}", std::process::id());
    let _ = run_write(&connection, &format!("DROP SCHEMA {schema} CASCADE"));
    run_write(&connection, &format!("CREATE SCHEMA {schema}")).expect("create schema");
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        run_write(&connection, &format!("CREATE COLUMN TABLE {schema}.BIG (ID INTEGER)")).expect("create BIG");
        run_write(
            &connection,
            &format!("INSERT INTO {schema}.BIG SELECT GENERATED_PERIOD_START FROM SERIES_GENERATE_INTEGER(1, 1, 1001)"),
        )
        .expect("fill BIG");
        run_write(&connection, &format!("CREATE ROW TABLE {schema}.SMALL (ID INTEGER)")).expect("create SMALL");
        for id in 1..=3 {
            run_write(&connection, &format!("INSERT INTO {schema}.SMALL VALUES ({id})")).expect("fill SMALL");
        }
        run_write(&connection, &format!("CREATE VIEW {schema}.V AS SELECT ID FROM {schema}.SMALL")).expect("view");

        let counts = hana_scan::catalog_parity::load_row_counts(&connection, &schema).expect("read row counts");
        assert_eq!(counts.get("BIG"), Some(&1000));
        assert_eq!(counts.get("SMALL"), Some(&3));
        assert_eq!(counts.get("V"), None);

        let catalog = hana_scan::catalog_parity::load_schema(&connection, &schema, true).expect("read the schema");
        assert_eq!(catalog.row_counts, counts);
        assert!(catalog.columns.contains_key("V"));
        let without = hana_scan::catalog_parity::load_schema(&connection, &schema, false).expect("read the schema");
        assert!(without.row_counts.is_empty());
    }));
    let _ = run_write(&connection, &format!("DROP SCHEMA {schema} CASCADE"));
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// The text of one buffer of a `TrexHanaPushdown`.
fn pushdown_text(ptr: *mut u8, len: usize) -> Option<String> {
    (!ptr.is_null()).then(|| String::from_utf8(unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec()).unwrap())
}

/// Runs `sql` through the pushdown rewriter's C ABI: `Ok((alias, hana_sql, columns))` or `Err((alias, reason))`.
fn pushdown(sql: &str) -> Result<(String, String, usize), (Option<String>, String)> {
    pushdown_with(sql, 0, &[]).map(|(alias, hana_sql, columns, _)| (alias, hana_sql, columns))
}

/// One parameter for [`pushdown_with`]: the ABI type code and the value (`None` for NULL).
type Param<'a> = (u32, Option<&'a str>);

/// Runs `sql` with `params` through the pushdown rewriter's C ABI for session `session_id`:
/// `Ok((alias, hana_sql, columns, params_token))` or `Err((alias, reason))`.
fn pushdown_with(
    sql: &str,
    session_id: u64,
    params: &[Param<'_>],
) -> Result<(String, String, usize, u64), (Option<String>, String)> {
    let abi_params: Vec<hana_scan::TrexHanaParam> = params
        .iter()
        .map(|&(type_code, value)| hana_scan::TrexHanaParam {
            type_code,
            is_null: value.is_none() as u32,
            value_ptr: value.map_or(std::ptr::null(), str::as_ptr),
            value_len: value.map_or(0, str::len),
        })
        .collect();
    let mut out = hana_scan::TrexHanaPushdown {
        alias_ptr: std::ptr::null_mut(),
        alias_len: 0,
        hana_sql_ptr: std::ptr::null_mut(),
        hana_sql_len: 0,
        columns: 0,
        reason_ptr: std::ptr::null_mut(),
        reason_len: 0,
        params_token: 0,
    };
    let rewritten = unsafe {
        hana_scan::trex_hana_pushdown_rewrite(
            sql.as_ptr(),
            sql.len(),
            session_id,
            abi_params.as_ptr(),
            abi_params.len(),
            &mut out,
        )
    };
    let alias = pushdown_text(out.alias_ptr, out.alias_len);
    let result = if rewritten == 1 {
        Ok((
            alias.expect("alias"),
            pushdown_text(out.hana_sql_ptr, out.hana_sql_len).expect("sql"),
            out.columns,
            out.params_token,
        ))
    } else {
        Err((alias, pushdown_text(out.reason_ptr, out.reason_len).expect("reason")))
    };
    unsafe { hana_scan::trex_hana_pushdown_free(&mut out) };
    result
}

/// A three-part DuckDB read of an attached HANA database is rewritten into HANA SQL that HANA runs, with DuckDB's
/// rows; of names that differ only in case, the first the attached catalog lists is read.
#[test]
fn test_pushdown_rewrite_runs_on_hana() {
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping test_pushdown_rewrite_runs_on_hana: {}", config.skip_reason);
        return;
    }
    let url = config.connection_url.clone();
    let schema = format!("ZZZ_PD_IT_{}", std::process::id());
    let conn = HanaConnection::new(url.clone()).expect("connect to HANA");
    let _ = run_write(&conn, &format!("DROP SCHEMA {schema} CASCADE"));
    run_write(&conn, &format!("CREATE SCHEMA {schema}")).expect("create schema");
    run_write(
        &conn,
        &format!("CREATE TABLE {schema}.PERSON (PERSON_ID INTEGER, YEAR_OF_BIRTH INTEGER, NAME NVARCHAR(20))"),
    )
    .expect("create table");
    for (id, year, name) in [(1, 1970, "a"), (2, 1985, "b"), (3, 1990, "c"), (4, 1990, "NULL")] {
        let name = if name == "NULL" { name.to_string() } else { format!("'{name}'") };
        run_write(&conn, &format!("INSERT INTO {schema}.PERSON VALUES ({id}, {year}, {name})")).expect("insert");
    }
    run_write(&conn, &format!("INSERT INTO {schema}.PERSON VALUES (5, NULL, 'e')")).expect("insert NULL year");
    run_write(&conn, &format!(r#"CREATE TABLE {schema}."Twin" (ID INTEGER)"#)).expect("create Twin");
    run_write(&conn, &format!(r#"CREATE TABLE {schema}."TWIN" (ID INTEGER)"#)).expect("create TWIN");

    let alias = format!("pd_it_{}", std::process::id());
    let generation = hana_scan::attach_registry::register(&alias, &url);
    let lower = schema.to_lowercase();
    // The pool binds a statement before it offers it; without an engine, record what binding tells it.
    hana_scan::attach_registry::list_and_bind_like_the_engine(&alias, generation, &url, &lower, &["person", "twin"])
        .expect("list and bind");

    // The key has a NULL row (person 5); DuckDB sorts NULL last in both directions. Ordering by text is declined
    // (collation is not proven equal), so the keys are integers.
    for (direction, expected_ids) in [("DESC", [3, 4, 2, 5]), ("ASC", [2, 3, 4, 5])] {
        let (rewritten_alias, hana_sql, columns) = pushdown(&format!(
            "SELECT person_id, name FROM {alias}.{lower}.person WHERE year_of_birth > 1980 OR year_of_birth IS NULL \
             ORDER BY year_of_birth {direction}, person_id"
        ))
        .expect("rewritten");
        assert_eq!(rewritten_alias, alias);
        assert_eq!(columns, 2);
        let rows = conn.query(&hana_sql).expect("HANA runs the rewritten statement");
        let mut got = Vec::new();
        for row in rows {
            let row = row.expect("row");
            let id: i32 = row[0].clone().try_into().expect("id");
            let name: Option<String> = row[1].clone().try_into().expect("name");
            got.push((id, name));
        }
        let names = [(2, Some("b")), (3, Some("c")), (4, None), (5, Some("e"))];
        let expected: Vec<(i32, Option<String>)> = expected_ids
            .iter()
            .map(|id| {
                let (_, name) = names.iter().find(|(i, _)| i == id).expect("known id");
                (*id, name.map(str::to_string))
            })
            .collect();
        assert_eq!(got, expected, "{direction}");
    }

    // Case twins: the attached catalog lists "TWIN" before "Twin" and the engine binds every spelling to it.
    // (The schema listing is every schema, as for an ATTACH without SCHEMAS.)
    for name in ["twin", "Twin", r#""Twin""#, r#""TWIN""#] {
        let (_, hana_sql, _) = pushdown(&format!("SELECT * FROM {alias}.{lower}.{name}")).expect("rewritten");
        assert!(hana_sql.contains(&format!(r#""{schema}"."TWIN""#)), "{name}: {hana_sql}");
    }

    hana_scan::attach_registry::unregister(&alias, generation);
    let _ = run_write(&conn, &format!("DROP SCHEMA {schema} CASCADE"));
}

/// A parameterised DuckDB read is rewritten with the parameters' DuckDB types into HANA SQL with `?`, and HANA, with
/// the values the rewriter kept bound (text as NVARCHAR, integers as their declared type, NULL as a typed NULL, a
/// repeated `$n` once per `?`), returns DuckDB's rows. A value the translation does not admit (non-ASCII under
/// `upper`, an integer DuckDB reads differently) is declined, so that execution runs in the engine.
#[test]
fn test_pushdown_rewrite_binds_parameters() {
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping test_pushdown_rewrite_binds_parameters: {}", config.skip_reason);
        return;
    }
    const VARCHAR: u32 = 1;
    const INTEGER: u32 = 4;
    const BIGINT: u32 = 5;
    let url = config.connection_url.clone();
    let schema = format!("ZZZ_PD_PARAM_{}", std::process::id());
    let conn = HanaConnection::new(url.clone()).expect("connect to HANA");
    let _ = run_write(&conn, &format!("DROP SCHEMA {schema} CASCADE"));
    run_write(&conn, &format!("CREATE SCHEMA {schema}")).expect("create schema");
    run_write(
        &conn,
        &format!("CREATE COLUMN TABLE {schema}.PERSON (PERSON_ID INTEGER, YEAR_OF_BIRTH INTEGER, B BIGINT, NAME NVARCHAR(20))"),
    )
    .expect("create table");
    for row in [
        "1, 1970, 10000000000, 'a'",
        "2, 1985, -5, 'b'",
        "3, 1990, 3, 'c'",
        "4, 1990, NULL, NULL",
        "5, NULL, 0, 'e'",
        "6, 1985, 10000000000, 'Straße'",
    ] {
        run_write(&conn, &format!("INSERT INTO {schema}.PERSON VALUES ({row})")).expect("insert");
    }
    let alias = format!("pd_param_{}", std::process::id());
    let generation = hana_scan::attach_registry::register(&alias, &url);
    let lower = schema.to_lowercase();
    hana_scan::attach_registry::list_and_bind_like_the_engine(&alias, generation, &url, &lower, &["person"])
        .expect("list and bind");
    let table = format!("{alias}.{lower}.person");
    let session_id = 4242;

    // (statement, parameters, DuckDB's person_ids in order)
    let cases: Vec<(String, Vec<Param<'_>>, Vec<i32>)> = vec![
        (
            format!("SELECT person_id FROM {table} WHERE year_of_birth = $1 ORDER BY person_id"),
            vec![(INTEGER, Some("1990"))],
            vec![3, 4],
        ),
        // A NULL value compares unknown: no row.
        (format!("SELECT person_id FROM {table} WHERE year_of_birth = $1 ORDER BY person_id"), vec![(INTEGER, None)], vec![]),
        (format!("SELECT person_id FROM {table} WHERE name = $1 ORDER BY person_id"), vec![(VARCHAR, None)], vec![]),
        // A NULL text parameter IS NULL; coalesce keeps the column.
        (
            format!("SELECT person_id FROM {table} WHERE $1 IS NULL AND coalesce(name, $1) IS NULL ORDER BY person_id"),
            vec![(VARCHAR, None)],
            vec![4],
        ),
        // A repeated $1 binds once per `?`; an IN list of parameters.
        (
            format!("SELECT person_id FROM {table} WHERE year_of_birth IN ($1, $2) OR person_id = $1 OR person_id = $3 ORDER BY person_id"),
            vec![(INTEGER, Some("1970")), (INTEGER, Some("1985")), (INTEGER, Some("5"))],
            vec![1, 2, 5, 6],
        ),
        (
            format!("SELECT person_id FROM {table} WHERE person_id NOT IN ($1, $2) ORDER BY person_id"),
            vec![(INTEGER, Some("1")), (INTEGER, Some("2"))],
            vec![3, 4, 5, 6],
        ),
        // NOT IN with a NULL: no row.
        (
            format!("SELECT person_id FROM {table} WHERE person_id NOT IN ($1, $2) ORDER BY person_id"),
            vec![(INTEGER, Some("1")), (INTEGER, None)],
            vec![],
        ),
        // BIGINT values beyond INTEGER.
        (
            format!("SELECT person_id FROM {table} WHERE b = $1 ORDER BY person_id"),
            vec![(BIGINT, Some("10000000000"))],
            vec![1, 6],
        ),
        (format!("SELECT person_id FROM {table} WHERE name = $1 ORDER BY person_id"), vec![(VARCHAR, Some("Straße"))], vec![6]),
        (
            format!("SELECT person_id FROM {table} WHERE name IN ($1, $2) ORDER BY person_id"),
            vec![(VARCHAR, Some("a")), (VARCHAR, Some("c"))],
            vec![1, 3],
        ),
        // upper with an ASCII value.
        (
            format!("SELECT person_id FROM {table} WHERE upper(name) = upper($1) ORDER BY person_id"),
            vec![(VARCHAR, Some("B"))],
            vec![2],
        ),
    ];
    for (sql, params, expected) in &cases {
        let (_, hana_sql, columns, token) =
            pushdown_with(sql, session_id, params).unwrap_or_else(|(_, reason)| panic!("{sql}: declined: {reason}"));
        assert_eq!(columns, 1);
        assert_ne!(token, 0, "{sql}");
        assert!(hana_sql.contains('?'), "{sql}");
        let rows = hana_scan::pushdown_params::query(&conn, token, session_id, &alias, &hana_sql)
            .unwrap_or_else(|e| panic!("{sql}: HANA failed: {e}"));
        let got: Vec<i32> = rows.into_iter().map(|row| row[0].clone().try_into().expect("person_id")).collect();
        assert_eq!(&got, expected, "{sql}");
        // Kept for this statement and session only, until released.
        assert!(!hana_scan::pushdown_params::kept(token, session_id + 1, &alias, &hana_sql));
        assert_eq!(hana_scan::trex_hana_pushdown_release_params(token), 1);
        assert!(!hana_scan::pushdown_params::kept(token, session_id, &alias, &hana_sql));
    }

    // Not admitted: DuckDB must run these executions.
    let upper = format!("SELECT person_id FROM {table} WHERE upper(name) = upper($1) ORDER BY person_id");
    let by_year = format!("SELECT person_id FROM {table} WHERE year_of_birth = $1 ORDER BY person_id");
    for (sql, params) in [
        (&upper, vec![(VARCHAR, Some("straße"))]),
        (&upper, vec![(VARCHAR, Some("İ"))]),
        (&by_year, vec![(INTEGER, Some("01990"))]),
        (&by_year, vec![(INTEGER, Some("1990.0"))]),
        (&by_year, vec![(INTEGER, Some("4294967296"))]),
    ] {
        let declined = pushdown_with(sql, session_id, &params).map(|_| ()).expect_err("not admitted");
        assert_eq!(declined, (Some(alias.clone()), "parameter value not admitted".to_string()), "{sql}");
    }

    hana_scan::attach_registry::unregister(&alias, generation);
    let _ = run_write(&conn, &format!("DROP SCHEMA {schema} CASCADE"));
}

/// The longest statement a scan issues for a join's runtime filters - an `IN` list of `MAX_RUNTIME_IN_LIST` (1000)
/// keys next to a key range, over a widened integer column - runs on HANA and returns exactly the matching rows.
#[test]
fn test_runtime_join_filter_statement_runs_on_hana() {
    common::setup();
    let config = common::HanaTestConfig::new();
    if config.should_skip {
        println!("Skipping test_runtime_join_filter_statement_runs_on_hana: {}", config.skip_reason);
        return;
    }
    let conn = HanaConnection::new(config.connection_url.clone()).expect("connect to HANA");
    let schema = format!("ZZZ_JF_IT_{}", std::process::id());
    let _ = run_write(&conn, &format!("DROP SCHEMA {schema} CASCADE"));
    run_write(&conn, &format!("CREATE SCHEMA {schema}")).expect("create schema");
    run_write(&conn, &format!("CREATE COLUMN TABLE {schema}.K (ID INTEGER, NAME NVARCHAR(20))")).expect("create table");
    run_write(
        &conn,
        &format!(
            "INSERT INTO {schema}.K SELECT GENERATED_PERIOD_START, 'n' || TO_VARCHAR(GENERATED_PERIOD_START) \
             FROM SERIES_GENERATE_INTEGER(1, 1, 5001)"
        ),
    )
    .expect("insert");

    // Every third id up to 3000, plus keys that do not exist.
    let keys: Vec<String> = (1..=1000).map(|i| (i * 3 + if i > 990 { 10_000 } else { 0 }).to_string()).collect();
    let sql = format!(
        r#"SELECT "NAME", "ID" FROM "{schema}"."K" WHERE ("ID" IN ({})) AND (("ID" >= 3) AND ("ID" <= 13000))"#,
        keys.join(", ")
    );
    assert_eq!(count_rows(&conn, &sql).expect("HANA runs the statement"), 990);

    let _ = run_write(&conn, &format!("DROP SCHEMA {schema} CASCADE"));
}
