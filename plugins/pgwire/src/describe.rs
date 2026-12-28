//! Result and parameter types of a statement, without running it.
//!
//! duckdb-rs only knows a statement's columns after execution, so statements are
//! prepared through the C API on connections reserved for this purpose.

use std::ffi::{CStr, CString};
use std::sync::{Mutex, OnceLock};

use duckdb::arrow::array::{Array, StringArray};
use duckdb::{ffi, Connection};
use pgwire::api::Type;

use crate::sql_text;

const POOL_SIZE: usize = 4;

struct RawConn(ffi::duckdb_connection);
// SAFETY: only used under its mutex.
unsafe impl Send for RawConn {}

static CONNECTIONS: OnceLock<Vec<Mutex<RawConn>>> = OnceLock::new();

/// Table functions that run their query while binding: preparing a statement
/// that calls one already has its effects.
const RUN_WHILE_BINDING: &[&str] = &["trex_db_query", "pg_scan"];

/// Open the connections. The database handle is only valid while the extension
/// loads, so this cannot happen on first use.
pub(crate) fn init(conn: &Connection) -> Result<(), String> {
    let mut conns = Vec::with_capacity(POOL_SIZE);
    for i in 0..POOL_SIZE {
        let mut con: ffi::duckdb_connection = std::ptr::null_mut();
        let rc = unsafe { ffi::duckdb_connect(conn.raw_database(), &mut con) };
        if rc != ffi::DuckDBSuccess || con.is_null() {
            return Err(format!("describe connection {i} failed"));
        }
        let con = RawConn(con);
        // The optimizer evaluates calls with constant arguments.
        run(&con, "PRAGMA disable_optimizer")?;
        conns.push(Mutex::new(con));
    }
    CONNECTIONS.set(conns).map_err(|_| "describe connections already stored".to_string())
}

fn c_string(sql: &str) -> Result<CString, String> {
    CString::new(sql).map_err(|_| "statement contains a NUL byte".to_string())
}

unsafe fn text(ptr: *const std::os::raw::c_char) -> String {
    if ptr.is_null() {
        String::new()
    } else {
        CStr::from_ptr(ptr).to_string_lossy().into_owned()
    }
}

fn run(con: &RawConn, sql: &str) -> Result<(), String> {
    let sql = c_string(sql)?;
    unsafe {
        let mut result: ffi::duckdb_result = std::mem::zeroed();
        let rc = ffi::duckdb_query(con.0, sql.as_ptr(), &mut result);
        let error = (rc != ffi::DuckDBSuccess).then(|| text(ffi::duckdb_result_error(&mut result)));
        ffi::duckdb_destroy_result(&mut result);
        error.map_or(Ok(()), Err)
    }
}

/// What preparing a statement tells about it.
#[derive(Debug, Clone, Default)]
struct Prepared {
    params: Vec<Type>,
    columns: Vec<(String, Type)>,
}

fn prepare(con: &RawConn, sql: &str) -> Result<Prepared, String> {
    let c_sql = c_string(sql)?;
    unsafe {
        let mut stmt: ffi::duckdb_prepared_statement = std::ptr::null_mut();
        let rc = ffi::duckdb_prepare(con.0, c_sql.as_ptr(), &mut stmt);
        let out = if rc == ffi::DuckDBSuccess {
            Ok(Prepared {
                params: (1..=ffi::duckdb_nparams(stmt))
                    .map(|i| param_pg_type(ffi::duckdb_param_type(stmt, i)))
                    .collect(),
                columns: (0..ffi::duckdb_prepared_statement_column_count(stmt))
                    .map(|i| {
                        let name = ffi::duckdb_prepared_statement_column_name(stmt, i);
                        let column = (text(name), column_pg_type(ffi::duckdb_prepared_statement_column_type(stmt, i)));
                        ffi::duckdb_free(name as *mut _);
                        column
                    })
                    .collect(),
            })
        } else {
            Err(format!("prepare: {}", text(ffi::duckdb_prepare_error(stmt))))
        };
        ffi::duckdb_destroy_prepare(&mut stmt);
        out
    }
}

/// Wire type of a result column. Must agree with `arrow_type_to_pg_type` for the
/// Arrow type the engine exports, since clients decode rows by this answer.
pub(crate) fn column_pg_type(ty: ffi::duckdb_type) -> Type {
    match ty {
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_BOOLEAN => Type::BOOL,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_TINYINT
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_SMALLINT
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_UTINYINT => Type::INT2,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_INTEGER | ffi::DUCKDB_TYPE_DUCKDB_TYPE_USMALLINT => Type::INT4,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_BIGINT | ffi::DUCKDB_TYPE_DUCKDB_TYPE_UINTEGER => Type::INT8,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_UBIGINT
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_HUGEINT
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_UHUGEINT
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_DECIMAL => Type::NUMERIC,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_FLOAT => Type::FLOAT4,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_DOUBLE => Type::FLOAT8,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_DATE => Type::DATE,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIME
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIME_TZ
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIME_NS => Type::TIME,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIMESTAMP
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIMESTAMP_S
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIMESTAMP_MS
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIMESTAMP_NS => Type::TIMESTAMP,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIMESTAMP_TZ | ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIMESTAMP_TZ_NS => Type::TIMESTAMPTZ,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_BLOB
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_BIT
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_BIGNUM
        | ffi::DUCKDB_TYPE_DUCKDB_TYPE_GEOMETRY => Type::BYTEA,
        _ => Type::TEXT,
    }
}

/// Wire type of a parameter: as for columns, but also types that columns send as
/// text and clients can encode natively.
fn param_pg_type(ty: ffi::duckdb_type) -> Type {
    match ty {
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_UUID => Type::UUID,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_INTERVAL => Type::INTERVAL,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_BLOB => Type::BYTEA,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIME_TZ => Type::TEXT,
        other => match column_pg_type(other) {
            Type::BYTEA => Type::TEXT,
            ty => ty,
        },
    }
}

/// All rows of a query on the client's session, as text.
fn session_rows(session_id: u64, sql: &str) -> Result<Vec<Vec<String>>, String> {
    let (_, batches) = trex_pool_client::session_execute(session_id, sql)?;
    let mut rows = Vec::new();
    for batch in &batches {
        for row in 0..batch.num_rows() {
            rows.push(
                batch
                    .columns()
                    .iter()
                    .map(|c| match c.as_any().downcast_ref::<StringArray>() {
                        Some(a) if a.is_valid(row) => a.value(row).to_string(),
                        _ => String::new(),
                    })
                    .collect(),
            );
        }
    }
    Ok(rows)
}

fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn quote_literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// Drop every statement the session prepared with PREPARE.
pub(crate) fn deallocate_all(session_id: u64) -> Result<(), String> {
    for row in session_rows(session_id, "SELECT name FROM duckdb_prepared_statements()")? {
        trex_pool_client::session_execute(session_id, &format!("DEALLOCATE {}", quote_ident(&row[0])))?;
    }
    Ok(())
}

/// A connection that resolves names the way the client's session does.
pub(crate) struct Describer {
    con: std::sync::MutexGuard<'static, RawConn>,
    session_id: u64,
    mirrored: bool,
}

impl Describer {
    /// `has_temp`: the session may have temporary objects, which shadow others.
    pub(crate) fn new(worker_id: usize, session_id: u64, has_temp: bool, sql: &str) -> Result<Self, String> {
        let path = session_rows(
            session_id,
            "SELECT coalesce(nullif(current_setting('search_path')::VARCHAR, ''), \
             '\"' || replace(current_database(), '\"', '\"\"') || '\".\"' || replace(current_schema(), '\"', '\"\"') || '\"')",
        )?;
        let path = path.first().and_then(|r| r.first()).cloned().unwrap_or_default();
        let conns = CONNECTIONS.get().ok_or("No describe connection available")?;
        let con = conns[worker_id % conns.len()].lock().unwrap_or_else(|e| e.into_inner());
        run(&con, &format!("SET SESSION search_path = {}", quote_literal(&path)))?;
        let mut describer = Self { con, session_id, mirrored: false };
        if has_temp {
            describer.mirror(sql)?;
        }
        Ok(describer)
    }

    /// Temporary tables and tables of an open transaction are only visible to the
    /// session: recreate the ones `sql` names, empty, until this describer drops.
    fn mirror(&mut self, sql: &str) -> Result<(), String> {
        self.mirrored = true;
        let columns = session_rows(
            self.session_id,
            &format!(
                "SELECT database_name, table_name, column_name, data_type FROM duckdb_columns() \
                 WHERE NOT internal AND contains(lower({}), lower(table_name)) AND (database_name = 'temp' \
                 OR (database_name = current_database() AND schema_name = current_schema())) \
                 ORDER BY (database_name = 'temp') DESC, table_name, column_index",
                quote_literal(sql)
            ),
        )?;
        run(&self.con, "BEGIN")?;
        let mut at = 0;
        while at < columns.len() {
            let table = columns[at..].iter().take_while(|c| c[..2] == columns[at][..2]);
            let defs: Vec<String> = table.map(|c| format!("{} {}", quote_ident(&c[2]), c[3])).collect();
            at += defs.len();
            // A temporary table comes first and keeps its name.
            let create = format!(
                "CREATE TEMP TABLE IF NOT EXISTS {} ({})",
                quote_ident(&columns[at - 1][1]),
                defs.join(", ")
            );
            if run(&self.con, &create).is_err() {
                let _ = run(&self.con, "ROLLBACK");
                return run(&self.con, "BEGIN");
            }
        }
        Ok(())
    }

    fn prepare(&mut self, sql: &str) -> Result<Prepared, String> {
        match prepare(&self.con, sql) {
            Err(e) if !self.mirrored && e.contains("does not exist") => {
                self.mirror(sql)?;
                prepare(&self.con, sql)
            }
            result => result,
        }
    }

    /// Types of the parameters `$1..$n`; the ones the client declared win, and
    /// text stands for a type the statement leaves open.
    pub(crate) fn parameter_types(&mut self, sql: &str, declared: &[Option<Type>]) -> Vec<Type> {
        let used = sql_text::parameters(sql);
        let count = used.last().copied().unwrap_or(0).max(declared.len());
        let declared = |i: usize| declared.get(i).cloned().flatten().filter(|t| *t != Type::UNKNOWN);
        let inferred = if used.iter().all(|n| declared(n - 1).is_some()) {
            Vec::new()
        } else {
            self.prepare(sql).map(|p| p.params).unwrap_or_default()
        };
        (0..count)
            .map(|i| {
                declared(i)
                    .or_else(|| used.binary_search(&(i + 1)).ok().and_then(|at| inferred.get(at).cloned()))
                    .unwrap_or(Type::TEXT)
            })
            .collect()
    }

    /// Columns of the rows `sql` returns, or `None` when it returns no rows.
    pub(crate) fn columns(&mut self, sql: &str) -> Result<Option<Vec<(String, Type)>>, String> {
        let returns_rows = sql_text::returns_rows(sql);
        match self.prepare(sql) {
            Ok(p) if !returns_rows && is_status_result(&p.columns) => Ok(None),
            Ok(p) => Ok(Some(p.columns)),
            Err(e) if e.contains("Parser Error") || e.contains("multiple statements") => Err(e),
            // The session may still resolve it; executing reports the real error.
            Err(_) if !returns_rows => Ok(None),
            Err(e) if sql_text::is_query(sql) => self.columns_from_session(sql, e).map(Some),
            Err(e) => Err(e),
        }
    }

    /// DESCRIBE on the session itself, for names only the session resolves.
    fn columns_from_session(&self, sql: &str, error: String) -> Result<Vec<(String, Type)>, String> {
        if !sql_text::parameters(sql).is_empty() {
            return Err(error);
        }
        let columns = session_rows(self.session_id, &format!("DESCRIBE {sql}"))?;
        let casts: Vec<String> =
            columns.iter().map(|c| format!("CAST(NULL AS {}) AS {}", c[1], quote_ident(&c[0]))).collect();
        prepare(&self.con, &format!("SELECT {}", casts.join(", "))).map(|p| p.columns)
    }
}

impl Drop for Describer {
    fn drop(&mut self) {
        if self.mirrored {
            let _ = run(&self.con, "ROLLBACK");
        }
    }
}

/// The engine answers statements without rows with a single status column.
fn is_status_result(columns: &[(String, Type)]) -> bool {
    match columns {
        [] => true,
        [(name, ty)] => (name == "Success" && *ty == Type::BOOL) || (name == "Count" && *ty == Type::INT8),
        _ => false,
    }
}

/// True when binding `sql` would already run something.
pub(crate) fn runs_while_binding(sql: &str) -> bool {
    sql_text::words(sql).iter().any(|w| RUN_WHILE_BINDING.contains(&w.as_str()))
}
