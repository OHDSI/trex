//! Returns a leased connection to the state of a freshly cloned one.
//!
//! The database handle an extension gets is only valid while it loads, so the
//! pool cannot clone a replacement later and resets each kind of session state
//! instead. Attached databases, global settings and loaded extensions belong
//! to the engine, not the session, and are left alone.

use duckdb::Connection;
use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};

/// Session-scoped settings by name; the value is `None` for a NULL setting.
type Settings = BTreeMap<String, Option<String>>;

struct Clean {
    settings: Settings,
    /// Never leased: shows what a new session sees after `SET GLOBAL`.
    reference: Mutex<Connection>,
}

static CLEAN: OnceLock<Clean> = OnceLock::new();

/// Records what a clean connection looks like. `reference` is kept.
pub fn init(reference: Connection) -> Result<(), String> {
    let settings = session_settings(&reference)?;
    let _ = CLEAN.set(Clean { settings, reference: Mutex::new(reference) });
    Ok(())
}

/// Keywords after which a session may hold state worth resetting.
const STATE_WORDS: &[&str] = &[
    "ATTACH", "CALL", "CONNECT", "DECLARE", "IMPORT", "INSTALL", "LOAD", "PRAGMA",
    "PREPARE", "RESET", "SET", "USE",
];

/// Coarse check for SQL that may leave session state behind. The reset costs a
/// few catalog queries, which would show on the FHIR write hot path
/// (BEGIN/INSERT/COMMIT). False positives only run a reset that was not needed.
pub fn sql_may_dirty_session(sql: &str) -> bool {
    sql_may_create_temp(sql)
        || sql
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|word| STATE_WORDS.iter().any(|w| w.eq_ignore_ascii_case(word)))
}

/// Listing temporary objects scans the catalog of every attached database, so
/// it only runs for sessions that may have created one.
pub fn sql_may_create_temp(sql: &str) -> bool {
    sql.contains('#')
        || sql
            .as_bytes()
            .windows(4)
            .any(|w| w.eq_ignore_ascii_case(b"TEMP"))
}

/// Resets `conn` and checks the result. On `Err` it must not be leased again.
pub fn reset(conn: &Connection, temp: bool) -> Result<(), String> {
    // Each fails when there is nothing to end; what they leave behind is
    // caught by the checks below.
    for sql in ["ROLLBACK", "DISCONNECT", "ROLLBACK"] {
        let _ = conn.execute_batch(sql);
    }
    if temp {
        drop_temp_objects(conn)?;
    }
    for name in names(conn, "SELECT name FROM duckdb_variables()")? {
        exec(conn, &format!("RESET VARIABLE {}", ident(&name)))?;
    }
    // The internal ones belong to the statements this code runs itself.
    for name in names(
        conn,
        "SELECT name FROM duckdb_prepared_statements() \
         WHERE NOT starts_with(name, 'duckdb_prepare_internal_')",
    )? {
        exec(conn, &format!("DEALLOCATE {}", ident(&name)))?;
    }
    exec(conn, "RESET SESSION search_path")?;
    reset_settings(conn)
}

fn reset_settings(conn: &Connection) -> Result<(), String> {
    let clean = CLEAN.get().ok_or("no clean connection recorded")?;
    let before = session_settings(conn)?;
    if before == clean.settings {
        return Ok(());
    }
    for (name, _) in differing(&before, &clean.settings) {
        let _ = conn.execute_batch(&format!("RESET SESSION {}", ident(&name)));
    }
    // A reset extension option stays set on the session at its default value,
    // which hides a global one; set it to what a new session would see.
    for (name, value) in differing(&session_settings(conn)?, &clean.settings) {
        let expected = {
            let reference = clean.reference.lock().unwrap_or_else(|e| e.into_inner());
            setting(&reference, &name)?
        };
        if value == expected {
            continue;
        }
        if let Some(v) = &expected {
            exec(conn, &format!("SET SESSION {} = '{}'", ident(&name), v.replace('\'', "''")))?;
        }
        if setting(conn, &name)? != expected {
            return Err(format!("setting {name} could not be reset"));
        }
    }
    Ok(())
}

fn differing(current: &Settings, clean: &Settings) -> Vec<(String, Option<String>)> {
    current
        .iter()
        .filter(|(name, value)| clean.get(*name) != Some(*value))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect()
}

fn session_settings(conn: &Connection) -> Result<Settings, String> {
    query(
        conn,
        "SELECT name, value FROM duckdb_settings(include_all := true) WHERE scope = 'LOCAL'",
        &[],
    )
    .map(|rows| rows.into_iter().collect())
}

fn setting(conn: &Connection, name: &str) -> Result<Option<String>, String> {
    query(
        conn,
        "SELECT name, value FROM duckdb_settings(include_all := true) WHERE name = ?",
        &[name],
    )
    .map(|rows| rows.into_iter().next().and_then(|(_, value)| value))
}

const TEMP_OBJECTS: &str = "\
    SELECT 'VIEW', view_name FROM duckdb_views() WHERE database_name = 'temp' AND NOT internal \
    UNION ALL SELECT 'TABLE', table_name FROM duckdb_tables() WHERE database_name = 'temp' \
    UNION ALL SELECT DISTINCT if(function_type = 'table_macro', 'MACRO TABLE', 'MACRO'), function_name \
        FROM duckdb_functions() WHERE database_name = 'temp' AND NOT internal \
    UNION ALL SELECT 'SEQUENCE', sequence_name FROM duckdb_sequences() WHERE database_name = 'temp' \
    UNION ALL SELECT 'TYPE', type_name FROM duckdb_types() WHERE database_name = 'temp' AND NOT internal";

fn drop_temp_objects(conn: &Connection) -> Result<(), String> {
    let mut left = usize::MAX;
    // An object another one depends on only drops in a later round.
    loop {
        let objects = query(conn, TEMP_OBJECTS, &[])?;
        if objects.is_empty() {
            return Ok(());
        }
        if objects.len() >= left {
            return Err(format!("{} temporary objects could not be dropped", objects.len()));
        }
        left = objects.len();
        for (kind, name) in objects {
            let name = ident(name.as_deref().unwrap_or_default());
            let _ = conn.execute_batch(&format!("DROP {kind} IF EXISTS temp.main.{name}"));
        }
    }
}

fn exec(conn: &Connection, sql: &str) -> Result<(), String> {
    conn.execute_batch(sql).map_err(|e| format!("{sql}: {e}"))
}

fn names(conn: &Connection, sql: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| format!("{sql}: {e}"))?;
    let rows = stmt
        .query_map([], |row| row.get(0))
        .map_err(|e| format!("{sql}: {e}"))?;
    rows.collect::<Result<_, _>>().map_err(|e| format!("{sql}: {e}"))
}

fn query(
    conn: &Connection,
    sql: &str,
    params: &[&str],
) -> Result<Vec<(String, Option<String>)>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| format!("{sql}: {e}"))?;
    let rows = stmt
        .query_map(duckdb::params_from_iter(params), |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| format!("{sql}: {e}"))?;
    rows.collect::<Result<_, _>>().map_err(|e| format!("{sql}: {e}"))
}

fn ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_words_match_whatever_follows_them() {
        for sql in [
            "SET\nsearch_path = 'a'",
            "use\t\"cache\"",
            "SELECT 1;USE/**/x",
            "RESET threads",
            "PRAGMA enable_profiling",
            "CALL enable_profiling()",
            "IMPORT DATABASE 'd'",
            "set variable x = 1",
        ] {
            assert!(sql_may_dirty_session(sql), "{sql:?}");
        }
    }

    #[test]
    fn state_words_match_whole_words_only() {
        for sql in [
            "SELECT * FROM t LIMIT 5 OFFSET 0",
            "SELECT used, reset_at, callable FROM datasets",
            "INSERT INTO observations VALUES (1, 'é')",
        ] {
            assert!(!sql_may_dirty_session(sql), "{sql:?}");
        }
    }

    #[test]
    fn only_temp_sql_asks_for_the_temp_object_scan() {
        assert!(sql_may_create_temp("create temporary view v as select 1"));
        assert!(sql_may_create_temp("CREATE TABLE temp.main.t (a INT)"));
        assert!(sql_may_create_temp("SELECT * FROM #scratch"));
        assert!(!sql_may_create_temp("USE \"cache\""));
        assert!(!sql_may_create_temp("é"));
    }

    #[test]
    fn differing_reports_changed_and_added_settings() {
        let settings = |v: &[(&str, Option<&str>)]| -> Settings {
            v.iter().map(|(k, v)| (k.to_string(), v.map(str::to_string))).collect()
        };
        let clean = settings(&[("a", Some("1")), ("b", None)]);
        assert!(differing(&clean, &clean).is_empty());
        let now = settings(&[("a", Some("2")), ("b", None), ("c", None)]);
        assert_eq!(
            differing(&now, &clean),
            vec![("a".to_string(), Some("2".to_string())), ("c".to_string(), None)]
        );
    }
}
