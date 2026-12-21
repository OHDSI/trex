//! Rewrites a DuckDB read of one attached HANA database into one HANA statement (through sqlrender-core's
//! `translate_duckdb_to_hana`), so the whole query can run on HANA instead of streaming its tables into the engine.
//! Exported as a C ABI ([`trex_hana_pushdown_rewrite`], [`trex_hana_pushdown_free`]) that the pool extension finds
//! with `dlsym`.
//!
//! A statement is rewritten only when every table it reads is a table of the same attached HANA database, written
//! with three parts, `<alias>.<schema>.<table>`. The rewriter has no DuckDB session, so it cannot tell whether a one-
//! or two-part name is a HANA table (the session's default database and schema), a temporary table, or a table of
//! another catalog; it therefore never passes a default schema, and the translator declines such names. Anything
//! else the translator has no verified translation for is declined too, with a reason that names the construct,
//! never the statement's text.
//!
//! The translator learns HANA's spelling of schemas, tables and columns, and the columns' types, from the system
//! views (`SYS.SCHEMAS`, `SYS.TABLES`, `SYS.VIEWS`, `SYS.TABLE_COLUMNS`, `SYS.VIEW_COLUMNS`), read over the attached
//! database's connection URL and cached per attach registration (alias and generation) for [`CATALOG_TTL`], as long
//! as the attached catalog trusts its own column cache. The schemas are those the attached catalog shows: its
//! `SCHEMAS` option, else every non-system schema the user can read.
//!
//! Names resolve to the HANA objects the engine binds them to, as recorded from the attached catalog's own list and
//! bind callbacks (`hana_engine_listing`): of names that differ only in case ("PERSON" and "person") the engine binds
//! every spelling, quoted or not, to the one reported first since ATTACH, and keeps a bound table's columns. A name
//! the engine has not listed, an object HANA no longer has, or columns that differ from the engine's binding decline,
//! as does a table whose columns differ only in case (the engine cannot bind it). The pool binds the statement
//! (`DESCRIBE`) before it offers it, so the engine has listed and bound every name the statement reads.

use std::cell::RefCell;
use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use polyglot_sql::{Dialect, DialectType, Expression, ExpressionWalk};
use sqlrender_core::{
    translate_duckdb_to_hana_with_params, DuckDbParamType, HanaCatalog, HanaColumn, HanaTable, ParamRule, ParamValue,
    PushdownSql, TranslateError,
};

use crate::hana_attach_registry::{self, AttachedHana};
use crate::hana_catalog::{catalog_engine_type, list_schemas_query, schema_columns_query, CatalogRow};
use crate::hana_engine_listing::{self, BoundColumns, Spelling};
use crate::hana_scan::safe_hana_connect;
use crate::HanaConnection;

/// How long the catalog read for a registration is used. The attached catalog rereads a schema's columns after the
/// same time, so both paths see a table altered in HANA at about the same time.
const CATALOG_TTL: Duration = Duration::from_secs(60);

/// What became of a statement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Rewrite {
    /// `sql` runs on the HANA database attached as `alias` and returns `columns` columns, in the statement's order.
    /// Its `?` take the statement's parameter values in `binds` order (input parameter index per `?`), when `params`
    /// (one rule per input parameter) admits them.
    Rewritten { alias: String, sql: String, columns: usize, binds: Vec<usize>, params: Vec<ParamRule> },
    /// The statement must run in the engine. `alias` is the HANA database it reads, when there is exactly one.
    /// `reason` names the construct, never the statement's text.
    Declined { alias: Option<String>, reason: String },
}

fn declined(alias: Option<&str>, reason: impl Into<String>) -> Rewrite {
    Rewrite::Declined { alias: alias.map(str::to_owned), reason: reason.into() }
}

/// The catalogs the statement's tables are qualified with (`h` of `h.s.t`), each once (ignoring case), in order of
/// appearance. One-part and two-part names add nothing. `Err` holds a decline reason.
fn table_catalogs(sql: &str) -> Result<Vec<String>, &'static str> {
    // Parsing runs where sqlrender-core runs polyglot: with stack to spare and panics caught. The tree is dropped
    // there too, since dropping a deep tree recurses.
    let parsed = sqlrender_core::guarded(AssertUnwindSafe(|| -> Result<Vec<String>, &'static str> {
        let statements = Dialect::get(DialectType::DuckDB).parse(sql).map_err(|_| "statement does not parse as DuckDB SQL")?;
        let [statement] = <[Expression; 1]>::try_from(statements).map_err(|_| "input of other than one statement")?;
        let mut catalogs: Vec<String> = Vec::new();
        for node in statement.dfs() {
            if let Expression::Table(table) = node {
                if let Some(catalog) = &table.catalog {
                    if !catalogs.iter().any(|known| known.to_lowercase() == catalog.name.to_lowercase()) {
                        catalogs.push(catalog.name.clone());
                    }
                }
            }
        }
        Ok(catalogs)
    }));
    parsed.unwrap_or(Err("DuckDB parser failed"))
}

/// What a statement's table names say about the attached HANA databases.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Names {
    /// No table name can be a table of an attached HANA database: every one has three parts and none is qualified
    /// with the alias of one (or there is no table name at all).
    NoHana,
    /// A table name is qualified with the alias of an attached HANA database (`alias.schema.table` or
    /// `alias.table`), or the input could not be parsed.
    Hana,
    /// No name is qualified with such an alias, but a one- or two-part name could reach one through the session's
    /// default database or search path, which only the session knows.
    Unqualified,
}

/// Classifies every statement of `sql` by its table names. Parses only; reads no catalog. While no HANA database
/// is attached, nothing can name one: `NoHana` without parsing.
pub(crate) fn classify(sql: &str) -> Names {
    classify_if_attached(hana_attach_registry::any_attached(), sql)
}

/// [`classify`] given whether any HANA database is attached. With one attached, input that does not parse is
/// `Hana` (it cannot be told).
fn classify_if_attached(any_attached: bool, sql: &str) -> Names {
    if !any_attached {
        return Names::NoHana;
    }
    let parsed = sqlrender_core::guarded(AssertUnwindSafe(|| -> Option<Names> {
        let statements = Dialect::get(DialectType::DuckDB).parse(sql).ok()?;
        let attached = |part: Option<&str>| part.is_some_and(|name| hana_attach_registry::lookup(name).is_some());
        let mut unqualified = false;
        for statement in &statements {
            for node in statement.dfs() {
                if let Expression::Table(table) = node {
                    let catalog = table.catalog.as_ref().map(|c| c.name.as_str());
                    let schema = table.schema.as_ref().map(|s| s.name.as_str());
                    if attached(catalog) || (catalog.is_none() && attached(schema)) {
                        return Some(Names::Hana);
                    }
                    unqualified |= catalog.is_none();
                }
            }
        }
        Some(if unqualified { Names::Unqualified } else { Names::NoHana })
    }));
    parsed.ok().flatten().unwrap_or(Names::Hana)
}

/// What the translator needs from HANA's catalog, before caching.
trait CatalogSource {
    /// The schemas the attached catalog shows.
    fn schemas(&self) -> Result<Vec<String>, String>;
    /// Every table and view of `schema` with its columns in declared order; empty columns for an object whose
    /// columns cannot all be read.
    fn objects(&self, schema: &str) -> Result<Vec<HanaTable>, String>;
}

/// The catalog of one registration as read so far, each part with the time it was read.
struct CatalogCache {
    generation: u64,
    schemas: Option<(Arc<Vec<String>>, Instant)>,
    objects: HashMap<String, (Arc<Vec<HanaTable>>, Instant)>,
}

/// `entry` if it was read less than [`CATALOG_TTL`] before `now`.
fn fresh<T: Clone>(entry: Option<&(T, Instant)>, now: Instant) -> Option<T> {
    entry.filter(|(_, read_at)| now.saturating_duration_since(*read_at) < CATALOG_TTL).map(|(value, _)| value.clone())
}

/// The catalog cache of each alias (by the registry's key), for its newest registration only.
static CACHES: OnceLock<Mutex<HashMap<String, Arc<Mutex<CatalogCache>>>>> = OnceLock::new();

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The cache for `attached`, registered as `alias`: a new one when there is none or when it belongs to another
/// registration of the alias.
fn cache_for(alias: &str, attached: &AttachedHana) -> Arc<Mutex<CatalogCache>> {
    let mut caches = lock(CACHES.get_or_init(Default::default));
    let entry = caches.entry(alias.to_lowercase()).or_insert_with(|| empty_cache(attached.generation));
    if lock(entry).generation != attached.generation {
        *entry = empty_cache(attached.generation);
    }
    entry.clone()
}

fn empty_cache(generation: u64) -> Arc<Mutex<CatalogCache>> {
    Arc::new(Mutex::new(CatalogCache { generation, schemas: None, objects: HashMap::new() }))
}

/// DuckDB's name match, as the translator makes it: ASCII case ignored.
fn key(name: &str) -> String {
    name.to_ascii_lowercase()
}

/// True when two of `table`'s columns differ only in case: the engine refuses to bind such a table.
fn has_case_twin_columns(table: &HanaTable) -> bool {
    let mut seen = std::collections::HashSet::new();
    table.columns.iter().any(|column| !seen.insert(key(&column.name)))
}

/// The [`HanaCatalog`] the translator reads at `now`: the cache, filled from `source` on a miss or once an entry is
/// older than [`CATALOG_TTL`] (the schema list and each schema's objects expire on their own, as the attached
/// catalog's column cache does). A failed read is not cached; it is remembered so the statement is declined for it
/// rather than for a missing table.
struct CachedCatalog<'a> {
    /// The registration whose engine record names resolve against.
    alias: &'a str,
    generation: u64,
    cache: &'a Mutex<CatalogCache>,
    now: Instant,
    source: &'a dyn CatalogSource,
    failure: RefCell<Option<String>>,
}

impl CachedCatalog<'_> {
    fn fail<T>(&self, error: String) -> Option<T> {
        self.failure.borrow_mut().get_or_insert(error);
        None
    }

    fn schemas(&self) -> Option<Arc<Vec<String>>> {
        if let Some(schemas) = fresh(lock(self.cache).schemas.as_ref(), self.now) {
            return Some(schemas);
        }
        match self.source.schemas() {
            Ok(schemas) => {
                let schemas = Arc::new(schemas);
                lock(self.cache).schemas = Some((schemas.clone(), self.now));
                Some(schemas)
            }
            Err(e) => self.fail(e),
        }
    }

    fn objects(&self, schema: &str) -> Option<Arc<Vec<HanaTable>>> {
        if let Some(objects) = fresh(lock(self.cache).objects.get(schema), self.now) {
            return Some(objects);
        }
        match self.source.objects(schema) {
            Ok(objects) => {
                let objects = Arc::new(objects);
                lock(self.cache).objects.insert(schema.to_owned(), (objects.clone(), self.now));
                Some(objects)
            }
            Err(e) => self.fail(e),
        }
    }
}

impl HanaCatalog for CachedCatalog<'_> {
    fn schema(&self, name: &str) -> Option<String> {
        let schemas = self.schemas()?;
        let bound = match hana_engine_listing::schema(self.alias, self.generation, name) {
            Some(Spelling::Bound(bound)) => bound,
            Some(Spelling::Ambiguous) => return self.fail("schema name the engine may bind to either of two case twins".to_owned()),
            None => return self.fail("schema not listed by the engine".to_owned()),
        };
        // The engine's spelling, if HANA still has it.
        schemas.iter().find(|schema| **schema == bound).cloned()
    }

    fn table(&self, schema: &str, name: &str) -> Option<HanaTable> {
        let objects = self.objects(schema)?;
        let bound = match hana_engine_listing::table(self.alias, self.generation, schema, name) {
            Some(Spelling::Bound(bound)) => bound,
            Some(Spelling::Ambiguous) => return self.fail("table name the engine may bind to either of two case twins".to_owned()),
            None => return self.fail("table not listed by the engine".to_owned()),
        };
        // Exactly the object the engine binds, never a case twin of it.
        let table = objects.iter().find(|table| table.name == bound)?;
        if has_case_twin_columns(table) {
            return self.fail("HANA table with column names that differ only in case".to_owned());
        }
        if table.columns.is_empty() {
            return None;
        }
        let names: Vec<String> = table.columns.iter().map(|column| column.name.clone()).collect();
        match hana_engine_listing::columns(self.alias, self.generation, schema, &table.name) {
            Some(BoundColumns::Declared(bound)) if bound == names => Some(table.clone()),
            _ => self.fail("HANA table columns differ from the engine's binding".to_owned()),
        }
    }
}

/// The catalog of an attached HANA database, read over one connection opened on first use.
struct HanaSource {
    attached: AttachedHana,
    connection: RefCell<Option<HanaConnection>>,
}

impl HanaSource {
    /// The rows of `query`, each read by `read`. Errors name what failed, never the URL.
    fn rows<T>(&self, query: &str, read: impl Fn(&hdbconnect::Row) -> T) -> Result<Vec<T>, String> {
        let mut connection = self.connection.borrow_mut();
        if connection.is_none() {
            *connection = Some(
                safe_hana_connect(self.attached.url.clone()).map_err(|_| "cannot connect to the attached HANA database")?,
            );
        }
        let result_set =
            connection.as_ref().expect("connected").query(query).map_err(|_| "HANA catalog query failed".to_owned())?;
        let mut rows = Vec::new();
        for row in result_set {
            rows.push(read(&row.map_err(|_| "HANA catalog row read failed".to_owned())?));
        }
        Ok(rows)
    }
}

fn text(row: &hdbconnect::Row, i: usize) -> Option<String> {
    row[i].clone().try_into::<Option<String>>().ok().flatten()
}

impl CatalogSource for HanaSource {
    fn schemas(&self) -> Result<Vec<String>, String> {
        let rows = self.rows(&list_schemas_query(self.attached.schemas.as_deref()), |row| text(row, 0))?;
        Ok(rows.into_iter().flatten().collect())
    }

    fn objects(&self, schema: &str) -> Result<Vec<HanaTable>, String> {
        // One row per column, or one with NULL columns for an object without column rows.
        let int = |row: &hdbconnect::Row, i: usize| row[i].clone().try_into::<Option<i32>>().ok().flatten();
        let rows = self.rows(&schema_columns_query(schema), |row| {
            text(row, 0).map(|object| CatalogRow {
                object,
                column: text(row, 1),
                position: int(row, 2),
                type_name: text(row, 3),
                length: int(row, 4),
                scale: int(row, 5),
            })
        })?;
        Ok(objects_from_rows(rows.into_iter().flatten()))
    }
}

/// Groups catalog rows into tables, columns in position order. An object with a column whose position or type is
/// unknown, or of a type the attached catalog does not declare (see `catalog_engine_type`), gets no columns, so it is
/// not pushed down: the engine reads such a table through the scan's own bind, whose types the translation was not
/// checked against.
fn objects_from_rows(rows: impl IntoIterator<Item = CatalogRow>) -> Vec<HanaTable> {
    let mut objects: Vec<(String, Option<Vec<(i32, HanaColumn)>>)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for CatalogRow { object, column, position, type_name, length, scale } in rows {
        let slot = *index.entry(object.clone()).or_insert_with(|| {
            objects.push((object, Some(Vec::new())));
            objects.len() - 1
        });
        let Some(name) = column else { continue };
        let entry = &mut objects[slot].1;
        let data_type = type_name.filter(|type_name| catalog_engine_type(type_name, length, scale).is_some());
        match (entry.as_mut(), position, data_type) {
            (Some(columns), Some(position), Some(data_type)) => columns.push((position, HanaColumn { name, data_type })),
            _ => *entry = None,
        }
    }
    objects
        .into_iter()
        .map(|(name, columns)| {
            let mut columns = columns.unwrap_or_default();
            columns.sort_by_key(|(position, _)| *position);
            HanaTable { name, columns: columns.into_iter().map(|(_, column)| column).collect() }
        })
        .collect()
}

/// The decline reason for a translator error. Only `Unsupported` names a construct; the others may quote the
/// statement and are replaced by their kind.
fn reason_of(error: &TranslateError) -> String {
    match error {
        TranslateError::Unsupported { construct, .. } => construct.clone(),
        TranslateError::Parse { .. } => "statement does not parse as DuckDB SQL".to_owned(),
        TranslateError::MultipleStatements(_) => "input of other than one statement".to_owned(),
        _ => "translator error".to_owned(),
    }
}

/// Rewrites the parameterless `sql` with the attach registry and the catalog read through `source`, at `now`.
#[cfg(test)]
fn rewrite_with(sql: &str, source: &dyn Fn(&AttachedHana) -> Box<dyn CatalogSource>, now: Instant) -> Rewrite {
    rewrite_with_params(sql, &[], source, now)
}

/// Rewrites `sql`, whose `$n` has DuckDB type `params[n - 1]`, with the attach registry and the catalog read through
/// `source`, at `now`.
fn rewrite_with_params(
    sql: &str,
    params: &[DuckDbParamType],
    source: &dyn Fn(&AttachedHana) -> Box<dyn CatalogSource>,
    now: Instant,
) -> Rewrite {
    let catalogs = match table_catalogs(sql) {
        Ok(catalogs) => catalogs,
        Err(reason) => return declined(None, reason),
    };
    let mut hana = catalogs.iter().filter_map(|alias| Some((alias.as_str(), hana_attach_registry::lookup(alias)?)));
    let Some((alias, attached)) = hana.next() else {
        return declined(None, "reads no table of an attached HANA database by its three-part name");
    };
    if hana.next().is_some() {
        return declined(None, "reads tables of more than one attached HANA database");
    }
    if catalogs.len() > 1 {
        return declined(Some(alias), "reads tables of an attached HANA database and of another catalog");
    }
    let cache = cache_for(alias, &attached);
    let source = source(&attached);
    let catalog = CachedCatalog {
        alias,
        generation: attached.generation,
        cache: &cache,
        now,
        source: source.as_ref(),
        failure: RefCell::new(None),
    };
    // No default schema: only `alias.schema.table` names are HANA tables (see the module documentation).
    let translated = translate_duckdb_to_hana_with_params(sql, alias, None, &catalog, params);
    if let Some(failure) = catalog.failure.into_inner() {
        return declined(Some(alias), failure);
    }
    match translated {
        // The pool relies on a rewrite carrying an alias, SQL and at least one column.
        Ok(pushdown) if alias.is_empty() || pushdown.sql.is_empty() || pushdown.columns == 0 => {
            declined(Some(alias).filter(|a| !a.is_empty()), "translator returned an empty statement")
        }
        Ok(pushdown) => Rewrite::Rewritten {
            alias: alias.to_owned(),
            sql: pushdown.sql,
            columns: pushdown.columns,
            binds: pushdown.binds,
            params: pushdown.params,
        },
        Err(error) => declined(Some(alias), reason_of(&error)),
    }
}

/// Rewrites `sql`, whose `$n` has DuckDB type `params[n - 1]`, reading HANA's catalog over the attached database's
/// connection.
pub(crate) fn rewrite(sql: &str, params: &[DuckDbParamType]) -> Rewrite {
    rewrite_with_params(
        sql,
        params,
        &|attached| Box::new(HanaSource { attached: attached.clone(), connection: RefCell::new(None) }) as Box<dyn CatalogSource>,
        Instant::now(),
    )
}

/// The decline reason for an execution whose parameter values the rewritten statement does not admit (see
/// `PushdownSql::admits`): the execution runs in the engine.
pub(crate) const NOT_ADMITTED: &str = "parameter value not admitted";

/// Checks one execution's parameter values (`values[n - 1]` for `$n`, typed `types[n - 1]`) against a rewritten
/// statement and, when it admits them, registers the values to bind to its `?` for session `session_id`: the token
/// to pass to the scan, or 0 when the statement has no `?`. `Err` holds the decline reason. Every execution is checked,
/// as `admits` requires.
pub(crate) fn admit(
    rewrite: &Rewrite,
    types: &[DuckDbParamType],
    values: &[crate::hana_pushdown_params::RawValue<'_>],
    session_id: u64,
) -> Result<u64, &'static str> {
    use crate::hana_pushdown_params::{bound, duckdb_value, register, BoundParams};
    let Rewrite::Rewritten { alias, sql, columns, binds, params } = rewrite else { return Ok(0) };
    if types.len() != values.len() || params.len() != values.len() {
        return Err("parameter count differs from the statement's");
    }
    // A value that is not used is not checked (admits skips it), so any stands in for one that cannot be read.
    let duckdb_values: Option<Vec<ParamValue<'_>>> = params
        .iter()
        .zip(types.iter().zip(values))
        .map(|(rule, (param_type, raw))| if rule.used { duckdb_value(*param_type, *raw) } else { Some(ParamValue::Null) })
        .collect();
    let push = PushdownSql { sql: sql.clone(), columns: *columns, binds: binds.clone(), params: params.clone() };
    let Some(duckdb_values) = duckdb_values.filter(|v| push.admits(v)) else { return Err(NOT_ADMITTED) };
    if binds.is_empty() {
        return Ok(0);
    }
    let bound_values = binds
        .iter()
        .map(|&index| duckdb_values.get(index).copied().map(bound))
        .collect::<Option<Vec<_>>>()
        .ok_or("translator bound a parameter the statement does not have")?;
    Ok(register(BoundParams { session_id, alias: alias.clone(), query: sql.clone(), values: bound_values }))
}

/// The version of the C ABI below ([`TrexHanaPushdown`], [`TrexHanaParam`] and the `trex_hana_pushdown_*` functions).
/// The pool uses the rewriter only when its own version is the same, so a pool and a `hana_scan` built from different
/// sources never read each other's structs. Bump it with any change to a signature, to a struct or to a function's
/// contract. Version 2 added parameters.
pub const TREX_HANA_PUSHDOWN_ABI_VERSION: u32 = 2;

/// Returns [`TREX_HANA_PUSHDOWN_ABI_VERSION`].
#[no_mangle]
pub extern "C" fn trex_hana_pushdown_abi_version() -> u32 {
    TREX_HANA_PUSHDOWN_ABI_VERSION
}

/// One parameter of a statement given to [`trex_hana_pushdown_rewrite`]: its DuckDB type and this execution's value.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct TrexHanaParam {
    /// The type DuckDB binds the parameter to: 1 VARCHAR, 2 TINYINT, 3 SMALLINT, 4 INTEGER, 5 BIGINT, 0 any other
    /// (a statement that uses such a parameter is declined).
    pub type_code: u32,
    /// Nonzero for SQL NULL; the value is then not read.
    pub is_null: u32,
    /// The value as text (`value_len` bytes of UTF-8, not NUL-terminated), as DuckDB is given it: an integer
    /// parameter's text is cast by DuckDB.
    pub value_ptr: *const u8,
    pub value_len: usize,
}

/// The result of [`trex_hana_pushdown_rewrite`]. Every pointer is null or owns `len` bytes of UTF-8 (not
/// NUL-terminated) allocated by this extension; [`trex_hana_pushdown_free`] frees them.
#[repr(C)]
pub struct TrexHanaPushdown {
    /// The alias of the HANA database the statement reads, when it reads exactly one (rewritten or declined).
    pub alias_ptr: *mut u8,
    pub alias_len: usize,
    /// The HANA statement, when rewritten.
    pub hana_sql_ptr: *mut u8,
    pub hana_sql_len: usize,
    /// The number of columns the HANA statement returns (aliased `c1` … `cN`), when rewritten.
    pub columns: usize,
    /// Why the statement was declined, when declined. Names a construct, never the statement's text or a value.
    pub reason_ptr: *mut u8,
    pub reason_len: usize,
    /// When rewritten and the HANA statement has `?`: the token under which this execution's values are kept for the
    /// scan (`trex_hana_scan_attached(…, params => '<token>')`), until [`trex_hana_pushdown_release_params`] drops
    /// them. 0 otherwise. [`trex_hana_pushdown_free`] does not drop them.
    pub params_token: u64,
}

const EMPTY: TrexHanaPushdown = TrexHanaPushdown {
    alias_ptr: std::ptr::null_mut(),
    alias_len: 0,
    hana_sql_ptr: std::ptr::null_mut(),
    hana_sql_len: 0,
    columns: 0,
    reason_ptr: std::ptr::null_mut(),
    reason_len: 0,
    params_token: 0,
};

/// An owned copy of `text` for the C side: (pointer, length), or (null, 0) for `None`.
fn export(text: Option<String>) -> (*mut u8, usize) {
    match text {
        None => (std::ptr::null_mut(), 0),
        Some(text) => {
            let bytes: Box<[u8]> = text.into_bytes().into_boxed_slice();
            let len = bytes.len();
            (Box::into_raw(bytes) as *mut u8, len)
        }
    }
}

/// # Safety
/// `ptr` and `len` come from [`export`] and are freed once.
unsafe fn release(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
    }
}

/// The types and values of `params`; `None` for a value that is not UTF-8 (or null without `is_null`).
///
/// # Safety
/// Each parameter's `value_ptr` points to `value_len` readable bytes, unless `is_null` is set.
unsafe fn read_params<'a>(params: &'a [TrexHanaParam]) -> (Vec<sqlrender_core::DuckDbParamType>, Option<Vec<Option<&'a str>>>) {
    let types = params.iter().map(|p| crate::hana_pushdown_params::param_type(p.type_code)).collect();
    let values = params
        .iter()
        .map(|p| {
            if p.is_null != 0 {
                return Some(None);
            }
            if p.value_ptr.is_null() {
                return (p.value_len == 0).then_some(Some(""));
            }
            std::str::from_utf8(std::slice::from_raw_parts(p.value_ptr, p.value_len)).ok().map(Some)
        })
        .collect();
    (types, values)
}

/// Rewrites the DuckDB statement `sql` (`sql_len` bytes of UTF-8) into HANA SQL, for one execution in pool session
/// `session_id` with the `params_len` parameters at `params` (`$n` is `params[n - 1]`; null when there are none).
/// Returns 1 when rewritten (alias, SQL, column count and, for a statement with `?`, the parameter token set), 0 when
/// declined (reason set, alias when known), including for invalid input and for values the rewritten statement does
/// not admit (reason "parameter value not admitted": the execution must run in the engine). `out` is overwritten
/// without freeing what it held; free it with [`trex_hana_pushdown_free`], and release a nonzero token with
/// [`trex_hana_pushdown_release_params`] once the statement has run. Never unwinds. Safe to call from many threads at
/// once: the registry and the catalog caches are behind locks, and each call reads HANA over its own connection.
/// Input holding more than one statement is declined.
///
/// # Safety
/// `sql` points to `sql_len` readable bytes (or is null), `params` to `params_len` [`TrexHanaParam`] whose values
/// are readable (or is null with `params_len` 0), and `out` to a writable [`TrexHanaPushdown`] (or is null).
#[no_mangle]
pub unsafe extern "C" fn trex_hana_pushdown_rewrite(
    sql: *const u8,
    sql_len: usize,
    session_id: u64,
    params: *const TrexHanaParam,
    params_len: usize,
    out: *mut TrexHanaPushdown,
) -> i32 {
    if out.is_null() {
        return 0;
    }
    out.write(EMPTY);
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        if sql.is_null() {
            return (declined(None, "no statement"), 0);
        }
        let params: &[TrexHanaParam] = match (params.is_null(), params_len) {
            (_, 0) => &[],
            (true, _) => return (declined(None, "parameters missing"), 0),
            (false, len) => std::slice::from_raw_parts(params, len),
        };
        let bytes = std::slice::from_raw_parts(sql, sql_len);
        let Ok(text) = std::str::from_utf8(bytes) else {
            return (declined(None, "statement is not UTF-8"), 0);
        };
        let (types, values) = read_params(params);
        // Not logged here: the pool logs every decline once, with its reason and the statement's hash.
        let outcome = rewrite(text, &types);
        let Rewrite::Rewritten { alias, .. } = &outcome else { return (outcome, 0) };
        let Some(values) = values else { return (declined(Some(alias), NOT_ADMITTED), 0) };
        match admit(&outcome, &types, &values, session_id) {
            Ok(token) => (outcome, token),
            Err(reason) => (declined(Some(alias), reason), 0),
        }
    }))
    .unwrap_or_else(|_| (declined(None, "internal error in the HANA rewriter"), 0));
    let result = &mut *out;
    match outcome {
        (Rewrite::Rewritten { alias, sql, columns, .. }, token) => {
            (result.alias_ptr, result.alias_len) = export(Some(alias));
            (result.hana_sql_ptr, result.hana_sql_len) = export(Some(sql));
            result.columns = columns;
            result.params_token = token;
            1
        }
        (Rewrite::Declined { alias, reason }, _) => {
            (result.alias_ptr, result.alias_len) = export(alias);
            (result.reason_ptr, result.reason_len) = export(Some(reason));
            0
        }
    }
}

/// Drops the parameter values kept under `token` by [`trex_hana_pushdown_rewrite`]. Returns 1 when there were any.
/// The pool calls it once the pushed statement has run (or will not run). Never unwinds; safe to call from many
/// threads at once.
#[no_mangle]
pub extern "C" fn trex_hana_pushdown_release_params(token: u64) -> i32 {
    catch_unwind(|| crate::hana_pushdown_params::release(token) as i32).unwrap_or(0)
}

/// Classifies the DuckDB input `sql` (`sql_len` bytes of UTF-8, one or more statements) by its table names, for the
/// pool to tell which statements are pushdown candidates: 0 when no table name can be a table of an attached HANA
/// database, 1 when one is qualified with the alias of one (also for input that does not parse or is not UTF-8),
/// 2 when only the session's default database or search path could make a one- or two-part name one. Never
/// unwinds; safe to call from many threads at once.
///
/// # Safety
/// `sql` points to `sql_len` readable bytes (or is null).
#[no_mangle]
pub unsafe extern "C" fn trex_hana_pushdown_classify(sql: *const u8, sql_len: usize) -> i32 {
    let names = catch_unwind(AssertUnwindSafe(|| {
        // The pool calls this for every query: no attached HANA database, no parse.
        if !hana_attach_registry::any_attached() {
            return Names::NoHana;
        }
        if sql.is_null() {
            return Names::Hana;
        }
        match std::str::from_utf8(std::slice::from_raw_parts(sql, sql_len)) {
            Ok(text) => classify(text),
            Err(_) => Names::Hana,
        }
    }))
    .unwrap_or(Names::Hana);
    match names {
        Names::NoHana => 0,
        Names::Hana => 1,
        Names::Unqualified => 2,
    }
}

/// Frees the buffers of a [`TrexHanaPushdown`] filled by [`trex_hana_pushdown_rewrite`] and resets it, so freeing
/// twice is harmless. Null is ignored.
///
/// # Safety
/// `out` is null or points to a [`TrexHanaPushdown`] last written by [`trex_hana_pushdown_rewrite`] or by this function.
#[no_mangle]
pub unsafe extern "C" fn trex_hana_pushdown_free(out: *mut TrexHanaPushdown) {
    if out.is_null() {
        return;
    }
    let result = out.read();
    out.write(EMPTY);
    let _ = catch_unwind(AssertUnwindSafe(|| {
        release(result.alias_ptr, result.alias_len);
        release(result.hana_sql_ptr, result.hana_sql_len);
        release(result.reason_ptr, result.reason_len);
    }));
}

/// Closes the HANA connections pooled for the pool session `session_id` (the pushed reads of a session borrow its
/// pooled connection, `session_id => …`), and returns how many it closed. The pool calls it when it destroys the
/// session, so a caller that never evicts (`trex_hana_evict_session`) does not leave a HANA connection open after the
/// session ends. Never unwinds; safe to call from many threads at once.
#[no_mangle]
pub extern "C" fn trex_hana_pushdown_release_session(session_id: u64) -> usize {
    catch_unwind(|| crate::hana_session_pool::evict(session_id)).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hana_attach_registry::register;
    use std::sync::atomic::{AtomicUsize, Ordering};

    // The registry and the catalog caches are process-wide and tests run in parallel: every test uses its own
    // aliases.

    fn column(name: &str, data_type: &str) -> HanaColumn {
        HanaColumn { name: name.to_owned(), data_type: data_type.to_owned() }
    }

    /// A HANA catalog in memory that counts its reads.
    #[derive(Default)]
    struct FakeSource {
        schemas: Vec<String>,
        objects: HashMap<String, Vec<HanaTable>>,
        reads: Arc<AtomicUsize>,
    }

    impl FakeSource {
        fn cdm() -> Self {
            let person = HanaTable {
                name: "PERSON".to_owned(),
                columns: vec![column("PERSON_ID", "BIGINT"), column("YEAR_OF_BIRTH", "INTEGER")],
            };
            FakeSource {
                schemas: vec!["CDM".to_owned()],
                objects: HashMap::from([("CDM".to_owned(), vec![person])]),
                reads: Arc::default(),
            }
        }
    }

    impl CatalogSource for FakeSource {
        fn schemas(&self) -> Result<Vec<String>, String> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            Ok(self.schemas.clone())
        }

        fn objects(&self, schema: &str) -> Result<Vec<HanaTable>, String> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            Ok(self.objects.get(schema).cloned().unwrap_or_default())
        }
    }

    /// A source factory handing out copies of `source` that share its read counter.
    fn sources(source: FakeSource) -> impl Fn(&AttachedHana) -> Box<dyn CatalogSource> {
        move |_| {
            Box::new(FakeSource {
                schemas: source.schemas.clone(),
                objects: source.objects.clone(),
                reads: source.reads.clone(),
            }) as Box<dyn CatalogSource>
        }
    }

    /// Records what the engine would have been told for `alias` had it listed and bound everything in `source`:
    /// schemas, tables and columns in the source's order.
    fn engine_lists(alias: &str, source: &FakeSource) {
        let generation = hana_attach_registry::lookup(alias).expect("registered").generation;
        hana_engine_listing::record_schemas(alias, generation, &source.schemas);
        for schema in &source.schemas {
            let objects = source.objects.get(schema).cloned().unwrap_or_default();
            let names: Vec<String> = objects.iter().map(|t| t.name.clone()).collect();
            hana_engine_listing::record_tables(alias, generation, schema, &names);
            for table in objects {
                let columns = table.columns.iter().map(|c| c.name.clone()).collect();
                hana_engine_listing::record_columns(alias, generation, schema, &table.name, columns);
            }
        }
    }

    /// Rewrites `sql` after the engine listed and bound everything in `source` for every attached alias it names.
    fn rewrite_fake(sql: &str, source: FakeSource) -> Rewrite {
        for alias in table_catalogs(sql).unwrap_or_default() {
            if hana_attach_registry::lookup(&alias).is_some() {
                engine_lists(&alias, &source);
            }
        }
        rewrite_with(sql, &sources(source), Instant::now())
    }

    fn reason(outcome: &Rewrite) -> &str {
        match outcome {
            Rewrite::Declined { reason, .. } => reason,
            other => panic!("expected a decline, got {other:?}"),
        }
    }

    #[test]
    fn single_catalog_select_is_rewritten() {
        register("rw_single", "hdbsql://u:p@h:30015/HDB", None, None);
        let outcome = rewrite_fake(
            "SELECT person_id FROM rw_single.cdm.person WHERE year_of_birth > 1980 ORDER BY person_id",
            FakeSource::cdm(),
        );
        let Rewrite::Rewritten { alias, sql, columns, .. } = outcome else { panic!("not rewritten: {outcome:?}") };
        assert_eq!(alias, "rw_single");
        assert_eq!(columns, 1);
        assert!(sql.contains(r#""CDM"."PERSON""#), "{sql}");
        assert!(sql.contains(r#""PERSON"."PERSON_ID" AS "c1""#), "{sql}");
        assert!(sql.contains("1980"), "{sql}");
        assert!(!sql.contains("rw_single"), "{sql}");
    }

    #[test]
    fn star_expands_to_every_column() {
        register("rw_star", "hdbsql://u:p@h:30015/HDB", None, None);
        let outcome = rewrite_fake("SELECT * FROM RW_STAR.CDM.PERSON", FakeSource::cdm());
        let Rewrite::Rewritten { alias, columns, .. } = outcome else { panic!("not rewritten: {outcome:?}") };
        assert_eq!(alias, "RW_STAR");
        assert_eq!(columns, 2);
    }

    #[test]
    fn two_hana_catalogs_decline() {
        register("rw_two_a", "hdbsql://u:p@a:30015/HDB", None, None);
        register("rw_two_b", "hdbsql://u:p@b:30015/HDB", None, None);
        let source = FakeSource::cdm();
        let reads = source.reads.clone();
        let outcome = rewrite_fake(
            "SELECT a.person_id FROM rw_two_a.cdm.person a JOIN rw_two_b.cdm.person b ON a.person_id = b.person_id",
            source,
        );
        assert_eq!(outcome, declined(None, "reads tables of more than one attached HANA database"));
        // Declined before HANA's catalog is read.
        assert_eq!(reads.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn hana_and_another_catalog_decline() {
        register("rw_mixed", "hdbsql://u:p@h:30015/HDB", None, None);
        let outcome = rewrite_fake(
            "SELECT p.person_id FROM rw_mixed.cdm.person p JOIN memory.main.t ON p.person_id = t.id",
            FakeSource::cdm(),
        );
        assert_eq!(
            outcome,
            declined(Some("rw_mixed"), "reads tables of an attached HANA database and of another catalog")
        );
    }

    #[test]
    fn names_without_the_alias_decline() {
        register("rw_short", "hdbsql://u:p@h:30015/HDB", Some("CDM"), None);
        for sql in ["SELECT * FROM person", "SELECT * FROM cdm.person", "SELECT * FROM unknown_db.cdm.person"] {
            let outcome = rewrite_fake(sql, FakeSource::cdm());
            assert!(matches!(outcome, Rewrite::Declined { alias: None, .. }), "{sql}: {outcome:?}");
        }
    }

    /// The HANA table a rewrite reads (`"S"."T"`).
    fn rewritten_sql(outcome: Rewrite) -> String {
        match outcome {
            Rewrite::Rewritten { sql, .. } => sql,
            other => panic!("not rewritten: {other:?}"),
        }
    }

    fn twin_source(order: &[&str]) -> FakeSource {
        let upper = FakeSource::cdm().objects["CDM"][0].clone();
        let mut source = FakeSource::cdm();
        let tables = order.iter().map(|name| HanaTable { name: (*name).to_owned(), ..upper.clone() }).collect();
        source.objects.insert("CDM".to_owned(), tables);
        source
    }

    #[test]
    fn case_twins_resolve_to_the_engines_spelling() {
        for (alias, listed, expected) in [
            ("rw_case_upper", ["PERSON", "person"], r#""CDM"."PERSON""#),
            ("rw_case_lower", ["person", "PERSON"], r#""CDM"."person""#),
        ] {
            register(alias, "hdbsql://u:p@h:30015/HDB", None, None);
            // Every spelling, quoted or not, reads the table the engine listed first.
            for name in ["person", "PERSON", r#""person""#, r#""PERSON""#, r#""Person""#] {
                let sql = rewritten_sql(rewrite_fake(&format!("SELECT person_id FROM {alias}.cdm.{name}"), twin_source(&listed)));
                assert!(sql.contains(expected), "{alias} {name}: {sql}");
            }
        }

        // Schemas too.
        register("rw_case_schema", "hdbsql://u:p@h:30015/HDB", None, None);
        let person = FakeSource::cdm().objects["CDM"][0].clone();
        let mut source = FakeSource::cdm();
        source.schemas = vec!["cdm".to_owned(), "CDM".to_owned()];
        source.objects.insert("cdm".to_owned(), vec![person]);
        let sql = rewritten_sql(rewrite_fake("SELECT person_id FROM rw_case_schema.CDM.person", source));
        assert!(sql.contains(r#""cdm"."PERSON""#), "{sql}");
    }

    #[test]
    fn a_twin_created_after_the_engine_listed_does_not_change_the_binding() {
        register("rw_case_late", "hdbsql://u:p@h:30015/HDB", None, None);
        // The engine listed and bound "person" only.
        engine_lists("rw_case_late", &twin_source(&["person"]));
        // HANA now also has "PERSON", which sorts first; the rewriter's own catalog read sees both.
        let outcome = rewrite_with("SELECT person_id FROM rw_case_late.cdm.PERSON", &sources(twin_source(&["PERSON", "person"])), Instant::now());
        assert!(rewritten_sql(outcome).contains(r#""CDM"."person""#));
        // The engine's table is gone from HANA (seen once the rewriter's catalog read expires): declined, not
        // resolved to the twin.
        let later = Instant::now() + CATALOG_TTL * 2;
        let outcome = rewrite_with("SELECT person_id FROM rw_case_late.cdm.person", &sources(twin_source(&["PERSON"])), later);
        assert_eq!(reason(&outcome), "DuckDB table unknown to HANA");
    }

    #[test]
    fn names_listed_with_two_spellings_decline() {
        register("rw_race", "hdbsql://u:p@h:30015/HDB", None, None);
        let generation = hana_attach_registry::lookup("rw_race").unwrap().generation;
        let source = twin_source(&["PERSON", "person"]);
        engine_lists("rw_race", &twin_source(&["person"]));
        // A second listing, around the creation of "PERSON", reports another first spelling for the name.
        hana_engine_listing::record_tables("rw_race", generation, "CDM", &["PERSON".to_owned(), "person".to_owned()]);
        let outcome = rewrite_with("SELECT person_id FROM rw_race.cdm.person", &sources(source), Instant::now());
        assert_eq!(reason(&outcome), "table name the engine may bind to either of two case twins");

        register("rw_race_schema", "hdbsql://u:p@h:30015/HDB", None, None);
        let generation = hana_attach_registry::lookup("rw_race_schema").unwrap().generation;
        engine_lists("rw_race_schema", &FakeSource::cdm());
        hana_engine_listing::record_schemas("rw_race_schema", generation, &["cdm".to_owned(), "CDM".to_owned()]);
        let outcome = rewrite_with("SELECT person_id FROM rw_race_schema.cdm.person", &sources(FakeSource::cdm()), Instant::now());
        assert_eq!(reason(&outcome), "schema name the engine may bind to either of two case twins");
    }

    #[test]
    fn names_the_engine_has_not_listed_or_bound_decline() {
        register("rw_unlisted", "hdbsql://u:p@h:30015/HDB", None, None);
        let sql = "SELECT person_id FROM rw_unlisted.cdm.person";
        let outcome = rewrite_with(sql, &sources(FakeSource::cdm()), Instant::now());
        assert_eq!(reason(&outcome), "schema not listed by the engine");
        let generation = hana_attach_registry::lookup("rw_unlisted").unwrap().generation;
        hana_engine_listing::record_schemas("rw_unlisted", generation, &["CDM".to_owned()]);
        let outcome = rewrite_with(sql, &sources(FakeSource::cdm()), Instant::now());
        assert_eq!(reason(&outcome), "table not listed by the engine");
        hana_engine_listing::record_tables("rw_unlisted", generation, "CDM", &["PERSON".to_owned()]);
        let outcome = rewrite_with(sql, &sources(FakeSource::cdm()), Instant::now());
        assert_eq!(reason(&outcome), "HANA table columns differ from the engine's binding");
        // Bound with other columns than HANA has now.
        hana_engine_listing::record_columns("rw_unlisted", generation, "CDM", "PERSON", vec!["PERSON_ID".to_owned()]);
        let outcome = rewrite_with(sql, &sources(FakeSource::cdm()), Instant::now());
        assert_eq!(reason(&outcome), "HANA table columns differ from the engine's binding");
    }

    #[test]
    fn engine_table_without_columns_declines() {
        register("rw_case_empty", "hdbsql://u:p@h:30015/HDB", None, None);
        let upper = FakeSource::cdm().objects["CDM"][0].clone();
        let mut source = FakeSource::cdm();
        source.objects.insert(
            "CDM".to_owned(),
            vec![HanaTable { name: "PERSON".to_owned(), columns: vec![] }, HanaTable { name: "person".to_owned(), ..upper }],
        );
        let outcome = rewrite_fake("SELECT person_id FROM rw_case_empty.cdm.person", source);
        assert_eq!(reason(&outcome), "DuckDB table unknown to HANA");
    }

    #[test]
    fn case_twin_columns_decline() {
        register("rw_case_columns", "hdbsql://u:p@h:30015/HDB", None, None);
        let mut source = FakeSource::cdm();
        let twins = HanaTable {
            name: "PERSON".to_owned(),
            columns: vec![column("PERSON_ID", "INTEGER"), column("person_id", "INTEGER")],
        };
        source.objects.insert("CDM".to_owned(), vec![twins]);
        let outcome = rewrite_fake("SELECT * FROM rw_case_columns.cdm.person", source);
        assert_eq!(
            outcome,
            declined(Some("rw_case_columns"), "HANA table with column names that differ only in case")
        );
    }

    #[test]
    fn classify_by_table_names() {
        register("cl_hana", "hdbsql://u:p@h:30015/HDB", None, None);
        for (sql, expected) in [
            ("SELECT 1", Names::NoHana),
            ("SELECT trex_hana_evict_session('42')", Names::NoHana),
            ("SELECT * FROM range(3)", Names::NoHana),
            ("SELECT * FROM memory.main.t", Names::NoHana),
            ("SELECT * FROM cl_hana.cdm.person", Names::Hana),
            ("SELECT * FROM CL_HANA.cdm.person", Names::Hana),
            ("SELECT * FROM cl_hana.person", Names::Hana),
            ("SELECT * FROM memory.main.t JOIN cl_hana.cdm.person p ON true", Names::Hana),
            ("SELECT * FROM memory.main.t WHERE id IN (SELECT person_id FROM cl_hana.cdm.person)", Names::Hana),
            ("SELECT 1; SELECT * FROM cl_hana.cdm.person", Names::Hana),
            ("SELECT * FROM t", Names::Unqualified),
            ("SELECT * FROM main.t", Names::Unqualified),
            ("WITH x AS (SELECT 1) SELECT * FROM x", Names::Unqualified),
            ("FROM local_t", Names::Unqualified),
            ("FROM cl_hana.cdm.person", Names::Hana),
            ("SELECT * FROM (", Names::Hana),
        ] {
            assert_eq!(classify(sql), expected, "{sql}");
        }
        let sql = "SELECT 1";
        assert_eq!(unsafe { trex_hana_pushdown_classify(sql.as_ptr(), sql.len()) }, 0);
        let sql = "SELECT * FROM cl_hana.cdm.person";
        assert_eq!(unsafe { trex_hana_pushdown_classify(sql.as_ptr(), sql.len()) }, 1);
        let sql = "SELECT * FROM t";
        assert_eq!(unsafe { trex_hana_pushdown_classify(sql.as_ptr(), sql.len()) }, 2);
        let bad = [0xffu8, 0xfe];
        assert_eq!(unsafe { trex_hana_pushdown_classify(bad.as_ptr(), bad.len()) }, 1);
        assert_eq!(unsafe { trex_hana_pushdown_classify(std::ptr::null(), 0) }, 1);
    }

    #[test]
    fn classify_without_attached_hana_parses_nothing() {
        for sql in [
            "SELECT * FROM h.cdm.person",
            "SELECT * FROM person",
            "SELECT * FROM (",
            "not sql at all ((",
            "SELECT 1",
        ] {
            assert_eq!(classify_if_attached(false, sql), Names::NoHana, "{sql}");
        }
        // With one attached, unparsable input stays conservative.
        assert_eq!(classify_if_attached(true, "SELECT * FROM ("), Names::Hana);
        assert_eq!(classify_if_attached(true, "SELECT 1"), Names::NoHana);
    }

    #[test]
    fn decline_reason_names_construct_not_sql() {
        register("rw_reason", "hdbsql://u:p@h:30015/HDB", None, None);
        let secret = "TopSecretLiteral";
        for sql in [
            format!("SELECT upper('{secret}') FROM rw_reason.cdm.person"),
            format!("SELECT person_id FROM rw_reason.cdm.person WHERE person_id = '{secret}'"),
            format!("SELECT person_id FROM rw_reason.cdm.person WHERE {secret}("),
            format!("DELETE FROM rw_reason.cdm.person WHERE person_id = '{secret}'"),
            format!("SELECT 1 FROM rw_reason.cdm.person; SELECT '{secret}'"),
        ] {
            let outcome = rewrite_fake(&sql, FakeSource::cdm());
            let reason = reason(&outcome);
            assert!(!reason.is_empty(), "{sql}");
            assert!(!reason.contains(secret), "{sql}: {reason}");
            assert!(!reason.contains("hdbsql") && !reason.contains("u:p@"), "{sql}: {reason}");
        }
    }

    #[test]
    fn trex_hana_scan_wraps_decline_without_url_or_literals() {
        register("rw_wrap", "hdbsql://u:p@h:30015/HDB", None, None);
        let url = "hdbsql://SYSTEM:TopSecret1@hana.example:30015/HDB";
        let inner = r#"SELECT * FROM "CDM"."PERSON" WHERE "NAME" = 'LiteralValue'"#.replace('\'', "''");
        for sql in [
            format!("SELECT * FROM trex_hana_scan('{inner}', '{url}')"),
            format!("SELECT * FROM rw_wrap.cdm.person p, trex_hana_scan('{inner}', '{url}') s"),
            format!("SELECT * FROM rw_wrap.cdm.person WHERE person_id IN (SELECT * FROM trex_hana_scan('{inner}', '{url}'))"),
        ] {
            let outcome = rewrite_fake(&sql, FakeSource::cdm());
            let reason = reason(&outcome);
            for secret in ["hdbsql", "TopSecret1", "hana.example", "SYSTEM", "LiteralValue", "PERSON\"", "trex_hana_scan"] {
                assert!(!reason.contains(secret), "{sql}: {reason}");
            }
        }
    }

    #[test]
    fn more_than_one_statement_declines() {
        register("rw_multi", "hdbsql://u:p@h:30015/HDB", None, None);
        let one = "SELECT person_id FROM rw_multi.cdm.person";
        assert!(matches!(rewrite_fake(one, FakeSource::cdm()), Rewrite::Rewritten { .. }));
        for sql in [
            format!("{one}; {one}"),
            format!("{one}; {one};"),
            format!("{one}; DELETE FROM rw_multi.cdm.person"),
            format!("{one}; SELECT 1"),
        ] {
            assert_eq!(rewrite_fake(&sql, FakeSource::cdm()), declined(None, "input of other than one statement"), "{sql}");
        }
    }

    #[test]
    fn concurrent_rewrites_share_one_cache() {
        register("rw_threads", "hdbsql://u:p@h:30015/HDB", None, None);
        let reads = Arc::new(AtomicUsize::new(0));
        let start = Instant::now();
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let reads = reads.clone();
                std::thread::spawn(move || {
                    let source = FakeSource { reads, ..FakeSource::cdm() };
                    engine_lists("rw_threads", &source);
                    let sources = sources(source);
                    for _ in 0..50 {
                        let outcome = rewrite_with("SELECT * FROM rw_threads.cdm.person", &sources, start);
                        assert!(matches!(outcome, Rewrite::Rewritten { columns: 2, .. }), "{outcome:?}");
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().expect("no panic");
        }
        // Concurrent first reads may each fill the cache, but never once per statement.
        assert!(reads.load(Ordering::SeqCst) <= 2 * 8, "{}", reads.load(Ordering::SeqCst));
    }

    #[test]
    fn catalog_lookups_are_cached_per_generation() {
        let sql = "SELECT person_id FROM rw_cache.cdm.person";
        let source = FakeSource::cdm();
        let reads = source.reads.clone();
        let sources = sources(source);
        let start = Instant::now();

        register("rw_cache", "hdbsql://u:p@h:30015/HDB", None, None);
        engine_lists("rw_cache", &FakeSource::cdm());
        assert!(matches!(rewrite_with(sql, &sources, start), Rewrite::Rewritten { .. }));
        let first = reads.load(Ordering::SeqCst);
        assert_eq!(first, 2, "one read of the schemas and one of the schema's objects");
        assert!(matches!(rewrite_with(sql, &sources, start + Duration::from_secs(1)), Rewrite::Rewritten { .. }));
        assert_eq!(reads.load(Ordering::SeqCst), first, "the second statement reads from the cache");

        // A re-ATTACH under the alias reads HANA's catalog again.
        register("RW_CACHE", "hdbsql://u:p@h:30015/HDB", None, None);
        engine_lists("rw_cache", &FakeSource::cdm());
        assert!(matches!(rewrite_with(sql, &sources, start + Duration::from_secs(2)), Rewrite::Rewritten { .. }));
        assert_eq!(reads.load(Ordering::SeqCst), 2 * first);

        // So does a cache older than the attached catalog's column cache.
        assert!(matches!(rewrite_with(sql, &sources, start + CATALOG_TTL * 2), Rewrite::Rewritten { .. }));
        assert_eq!(reads.load(Ordering::SeqCst), 3 * first);
    }

    #[test]
    fn each_cached_part_expires_on_its_own() {
        let mut source = FakeSource::cdm();
        source.schemas.push("VOCAB".to_owned());
        let concept = HanaTable { name: "CONCEPT".to_owned(), columns: vec![column("CONCEPT_ID", "INTEGER")] };
        source.objects.insert("VOCAB".to_owned(), vec![concept]);
        let reads = source.reads.clone();
        register("rw_expiry", "hdbsql://u:p@h:30015/HDB", None, None);
        engine_lists("rw_expiry", &source);
        let sources = sources(source);
        let start = Instant::now();
        let person = "SELECT person_id FROM rw_expiry.cdm.person";
        let concept = "SELECT concept_id FROM rw_expiry.vocab.concept";
        let rewritten = |sql: &str, at: Duration| matches!(rewrite_with(sql, &sources, start + at), Rewrite::Rewritten { .. });

        assert!(rewritten(person, Duration::ZERO));
        assert_eq!(reads.load(Ordering::SeqCst), 2, "the schemas and CDM's objects");
        assert!(rewritten(concept, CATALOG_TTL / 2));
        assert_eq!(reads.load(Ordering::SeqCst), 3, "VOCAB's objects; the schemas are cached");
        assert!(rewritten(concept, CATALOG_TTL + CATALOG_TTL / 4));
        assert_eq!(reads.load(Ordering::SeqCst), 4, "the expired schemas only; VOCAB's objects are still fresh");
        assert!(rewritten(person, CATALOG_TTL + CATALOG_TTL / 4));
        assert_eq!(reads.load(Ordering::SeqCst), 5, "CDM's expired objects");
    }

    #[test]
    fn failed_catalog_read_declines_and_is_not_cached() {
        struct Failing(Arc<AtomicUsize>);
        impl CatalogSource for Failing {
            fn schemas(&self) -> Result<Vec<String>, String> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Err("HANA catalog query failed".to_owned())
            }
            fn objects(&self, _schema: &str) -> Result<Vec<HanaTable>, String> {
                unreachable!("no schema was read")
            }
        }
        register("rw_fail", "hdbsql://u:p@h:30015/HDB", None, None);
        let reads = Arc::new(AtomicUsize::new(0));
        let failing = |_: &AttachedHana| Box::new(Failing(reads.clone())) as Box<dyn CatalogSource>;
        for _ in 0..2 {
            let outcome = rewrite_with("SELECT * FROM rw_fail.cdm.person", &failing, Instant::now());
            assert_eq!(outcome, declined(Some("rw_fail"), "HANA catalog query failed"));
        }
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn objects_from_rows_orders_columns_and_drops_unknown_types() {
        let row = |object: &str, column: Option<&str>, position: Option<i32>, data_type: Option<&str>| CatalogRow {
            object: object.to_owned(),
            column: column.map(str::to_owned),
            position,
            type_name: data_type.map(str::to_owned),
            length: None,
            scale: None,
        };
        let tables = objects_from_rows(vec![
            row("T", Some("B"), Some(2), Some("NVARCHAR")),
            row("T", Some("A"), Some(1), Some("INTEGER")),
            row("EMPTY", None, None, None),
            row("BAD", Some("X"), Some(1), None),
            // Types the attached catalog does not declare: the engine binds these through the scan instead.
            row("GEO", Some("ID"), Some(1), Some("INTEGER")),
            row("GEO", Some("SHAPE"), Some(2), Some("ST_GEOMETRY")),
            row("VEC", Some("V"), Some(1), Some("REAL_VECTOR")),
        ]);
        let by_name = |name: &str| tables.iter().find(|t| t.name == name).unwrap().columns.clone();
        assert_eq!(by_name("T"), vec![column("A", "INTEGER"), column("B", "NVARCHAR")]);
        assert!(by_name("EMPTY").is_empty());
        assert!(by_name("BAD").is_empty());
        assert!(by_name("GEO").is_empty());
        assert!(by_name("VEC").is_empty());
    }

    #[test]
    fn c_abi_rewrites_declines_and_frees() {
        // Nothing listens on port 1, so the catalog read fails at once.
        register("rw_abi", "hdbsql://u:p@127.0.0.1:1/HDB", None, None);
        let text = |ptr: *mut u8, len: usize| {
            (!ptr.is_null()).then(|| String::from_utf8(unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec()).unwrap())
        };
        let mut out = EMPTY;

        // Declined with the alias, for the failed catalog read; the reason does not carry the URL.
        let sql = "SELECT person_id FROM rw_abi.cdm.person";
        let rewritten = unsafe { trex_hana_pushdown_rewrite(sql.as_ptr(), sql.len(), 0, std::ptr::null(), 0, &mut out) };
        assert_eq!(rewritten, 0);
        assert_eq!(text(out.alias_ptr, out.alias_len).as_deref(), Some("rw_abi"));
        let reason = text(out.reason_ptr, out.reason_len).expect("reason");
        assert_eq!(reason, "cannot connect to the attached HANA database");
        assert!(out.hana_sql_ptr.is_null());
        unsafe { trex_hana_pushdown_free(&mut out) };
        assert!(out.alias_ptr.is_null() && out.reason_ptr.is_null());
        unsafe { trex_hana_pushdown_free(&mut out) };

        // A zeroed result, as the pool passes it, frees as a no-op.
        unsafe { trex_hana_pushdown_free(&mut out) };

        // Not UTF-8, null input, null output.
        let bad = [0xffu8, 0xfe];
        assert_eq!(unsafe { trex_hana_pushdown_rewrite(bad.as_ptr(), bad.len(), 0, std::ptr::null(), 0, &mut out) }, 0);
        assert_eq!(text(out.reason_ptr, out.reason_len).as_deref(), Some("statement is not UTF-8"));
        assert!(out.alias_ptr.is_null());
        unsafe { trex_hana_pushdown_free(&mut out) };
        assert_eq!(unsafe { trex_hana_pushdown_rewrite(std::ptr::null(), 0, 0, std::ptr::null(), 0, &mut out) }, 0);
        unsafe { trex_hana_pushdown_free(&mut out) };
        assert_eq!(
            unsafe { trex_hana_pushdown_rewrite(sql.as_ptr(), sql.len(), 0, std::ptr::null(), 0, std::ptr::null_mut()) },
            0
        );
        unsafe { trex_hana_pushdown_free(std::ptr::null_mut()) };
        // Parameters announced but missing.
        assert_eq!(unsafe { trex_hana_pushdown_rewrite(sql.as_ptr(), sql.len(), 0, std::ptr::null(), 1, &mut out) }, 0);
        assert_eq!(text(out.reason_ptr, out.reason_len).as_deref(), Some("parameters missing"));
        unsafe { trex_hana_pushdown_free(&mut out) };
        assert_eq!(out.params_token, 0);
    }

    /// PERSON of [`FakeSource::cdm`] with a text column.
    fn cdm_with_name() -> FakeSource {
        let source = FakeSource::cdm();
        let person = HanaTable {
            name: "PERSON".to_owned(),
            columns: vec![column("PERSON_ID", "BIGINT"), column("YEAR_OF_BIRTH", "INTEGER"), column("NAME", "NVARCHAR")],
        };
        FakeSource { objects: HashMap::from([("CDM".to_owned(), vec![person])]), ..source }
    }

    /// Rewrites `sql` with parameters of `types` after the engine listed and bound `source`.
    fn rewrite_fake_params(sql: &str, types: &[DuckDbParamType], source: FakeSource) -> Rewrite {
        for alias in table_catalogs(sql).unwrap_or_default() {
            if hana_attach_registry::lookup(&alias).is_some() {
                engine_lists(&alias, &source);
            }
        }
        rewrite_with_params(sql, types, &sources(source), Instant::now())
    }

    #[test]
    fn parameters_are_admitted_per_execution_and_bound_per_question_mark() {
        use crate::hana_pushdown_params::{lookup, release, Bound};
        use DuckDbParamType::{Integer, Varchar};
        register("rw_params", "hdbsql://u:p@h:30015/HDB", None, None);
        let types = [Integer, Integer, Varchar];
        let outcome = rewrite_fake_params(
            "SELECT person_id FROM rw_params.cdm.person \
             WHERE year_of_birth IN ($1, $2) OR year_of_birth = $1 OR upper(name) = upper($3) ORDER BY person_id",
            &types,
            cdm_with_name(),
        );
        let Rewrite::Rewritten { sql, binds, params, .. } = &outcome else { panic!("not rewritten: {outcome:?}") };
        assert_eq!(params.len(), 3);
        assert_eq!(binds.iter().filter(|&&b| b == 0).count(), 2, "repeated $1 binds twice: {binds:?}");
        assert_eq!(binds.len(), sql.matches('?').count());
        assert!(!sql.contains("1980"));

        // Admitted: values kept under a token, one per `?` in `binds` order, NULL included.
        let token = admit(&outcome, &types, &[Some("1980"), None, Some("Ann")], 5).expect("admitted");
        assert_ne!(token, 0);
        let kept = lookup(token, 5, "RW_PARAMS", sql).expect("kept for the statement");
        let expected: Vec<Bound> = binds
            .iter()
            .map(|&b| [Bound::Integer(1980), Bound::Null, Bound::Text("Ann".into())][b].clone())
            .collect();
        assert_eq!(kept.values, expected);
        assert!(release(token));

        // Checked again on every execution: a non-ASCII value under upper, an integer DuckDB would read differently
        // or out of range, a missing value.
        for values in [
            vec![Some("1980"), Some("1990"), Some("İ")],
            vec![Some("01980"), Some("1990"), Some("ann")],
            vec![Some("1980"), Some("4294967296"), Some("ann")],
            vec![Some("1980"), Some("x"), Some("ann")],
        ] {
            assert_eq!(admit(&outcome, &types, &values, 5), Err(NOT_ADMITTED), "{:?}", values.len());
        }
        assert!(admit(&outcome, &types, &[Some("1980"), Some("1990")], 5).is_err());
    }

    #[test]
    fn parameters_of_other_types_decline() {
        register("rw_params_other", "hdbsql://u:p@h:30015/HDB", None, None);
        let outcome = rewrite_fake_params(
            "SELECT person_id FROM rw_params_other.cdm.person WHERE year_of_birth = $1",
            &[DuckDbParamType::Other],
            cdm_with_name(),
        );
        assert!(matches!(outcome, Rewrite::Declined { .. }), "{outcome:?}");
        // Without types, a parameter declines as before.
        let outcome = rewrite_fake_params(
            "SELECT person_id FROM rw_params_other.cdm.person WHERE year_of_birth = $1",
            &[],
            cdm_with_name(),
        );
        assert!(matches!(outcome, Rewrite::Declined { .. }), "{outcome:?}");
    }

    #[test]
    fn parameterless_statements_need_no_token() {
        register("rw_params_none", "hdbsql://u:p@h:30015/HDB", None, None);
        let outcome = rewrite_fake_params("SELECT person_id FROM rw_params_none.cdm.person", &[], cdm_with_name());
        assert!(matches!(outcome, Rewrite::Rewritten { .. }), "{outcome:?}");
        assert_eq!(admit(&outcome, &[], &[], 1), Ok(0));
    }
}
