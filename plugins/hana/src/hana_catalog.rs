//! `ATTACH 'hdbsql://…' AS h (TYPE hana [, SCHEMA 'S'] [, SCHEMAS 'A,B'] [, WRITABLE true] [, SECRET 'name'])`: a
//! catalog of HANA schemas, tables and views, each table read through `trex_hana_scan('SELECT * FROM "S"."T"', url)`.
//! `SCHEMAS` limits the catalog to the listed schemas; without it every schema the user can read is in it. Read-only
//! unless attached with `WRITABLE true`, which allows INSERT and DELETE (see `hana_write`). With `SECRET`, the URL has
//! no password (`hdbsql://USER@host:port/DB`) and the connection takes it from that secret (see `hana_secrets`), so
//! `duckdb_databases()` never shows it.
//!
//! A table's columns are declared from HANA's catalog (`SYS.TABLE_COLUMNS`, `SYS.VIEW_COLUMNS`), read once per
//! schema, so listing tables does not probe each one. A table whose columns cannot be read or whose types cannot be
//! declared with certainty is left to the scan's own bind.
//!
//! With the columns, the row count of each table (`SYS.M_TABLES.RECORD_COUNT`) is read once per schema and handed
//! to the scan as its row-count estimate (`cardinality =>`), so the optimizer can tell a large table from a small
//! one, e.g. when it picks the build side of a hash join. `TREX_HANA_CARDINALITY=off` leaves the estimates out.

use duckdb_neo::{
    DuckDBType, Error as NeoError, FromValue, Parameters, Result, ToValue,
    connection::{Context, FFILink},
    extension::Extension,
    logical_type::LogicalTypeID as LogicalTypeId,
    storage_extension::{
        AttachInfo, DeleteInfo, InsertInfo, InsertSink, NameList, StorageExtensionBuilder, StorageExtensionCallbacks,
        TableBind,
    },
};
use hdbconnect::{Connection as HanaConnection, TypeId};
use std::collections::HashMap;
use std::error::Error;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::hana_scan::{HanaLogger, engine_type, safe_hana_connect, validate_hana_connection};
use crate::hana_write;

/// The `hana` storage type. `WRITES` is false on an engine without the storage extension write API, where only the
/// read callbacks are registered.
pub struct HanaStorage<const WRITES: bool>;

pub struct HanaCatalog {
    url: String,
    tables: SchemaCache,
    writable: bool,
    schemas: Option<Vec<String>>,
    /// The database alias and attach registry generation this catalog was registered under.
    registration: Option<(String, u64)>,
}

/// The engine drops a database's catalog state once it is detached (or replaced), which ends its registration. A
/// later ATTACH under the same alias has a newer generation and is kept.
impl Drop for HanaCatalog {
    fn drop(&mut self) {
        if let Some((alias, generation)) = &self.registration {
            crate::hana_attach_registry::unregister(alias, *generation);
            crate::hana_engine_listing::forget(alias, *generation);
        }
    }
}

/// The declared columns of one table or view, in `POSITION` order, or `None` when the table is left to the scan's
/// own bind: its columns could not be read, or one of them has a type that cannot be declared with certainty.
pub type TableColumns = Option<Vec<(String, LogicalTypeId)>>;

/// The columns of every table and view of one schema, by object name.
pub type SchemaColumns = HashMap<String, TableColumns>;

/// The row count of every table of one schema, by table name. Views have none.
pub type RowCounts = HashMap<String, u64>;

/// What the catalog read of one schema: the columns of its tables and views, and the row counts of its tables
/// (empty when they could not be read, or `TREX_HANA_CARDINALITY` is off).
#[derive(Debug, Clone, Default)]
pub struct SchemaCatalog {
    pub columns: SchemaColumns,
    pub row_counts: RowCounts,
}

/// What the catalog declares for one table or view: its columns (see [`TableColumns`]) and its row count, when
/// known.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TableInfo {
    pub columns: TableColumns,
    pub row_count: Option<u64>,
}

impl SchemaCatalog {
    /// The entry of `table`, or `None` when the schema had no such table or view when it was read.
    fn table(&self, table: &str) -> Option<TableInfo> {
        let columns = self.columns.get(table)?.clone();
        Some(TableInfo { columns, row_count: self.row_counts.get(table).copied() })
    }
}

/// The data format version the type mapping is written for. hdbconnect asks for it; an older server answers with a
/// lower one, under which several types travel under other wire types (BOOLEAN as TINYINT, for instance).
const CATALOG_DATA_FORMAT_VERSION: u8 = 8;

/// The HANA wire type the scan sees for a column declared as `type_name`, at [`CATALOG_DATA_FORMAT_VERSION`].
/// `length` and `scale` are the catalog's `LENGTH` (the precision, for DECIMAL) and `SCALE`. `None` for every type
/// whose wire type is not known with certainty.
pub(crate) fn catalog_type_id(type_name: &str, length: Option<i32>, scale: Option<i32>) -> Option<TypeId> {
    Some(match type_name {
        "BOOLEAN" => TypeId::BOOLEAN,
        "TINYINT" => TypeId::TINYINT,
        "SMALLINT" => TypeId::SMALLINT,
        "INTEGER" => TypeId::INT,
        "BIGINT" => TypeId::BIGINT,
        "REAL" => TypeId::REAL,
        "DOUBLE" => TypeId::DOUBLE,
        "DECIMAL" => match (length, scale) {
            (Some(precision), Some(_)) if precision <= 18 => TypeId::FIXED8,
            (Some(precision), Some(_)) if precision <= 28 => TypeId::FIXED12,
            (Some(precision), Some(_)) if precision <= 38 => TypeId::FIXED16,
            _ => TypeId::DECIMAL,
        },
        "SMALLDECIMAL" => TypeId::DECIMAL,
        "CHAR" => TypeId::CHAR,
        "VARCHAR" => TypeId::VARCHAR,
        "NCHAR" => TypeId::NCHAR,
        "NVARCHAR" => TypeId::NVARCHAR,
        "ALPHANUM" => TypeId::ALPHANUM,
        "SHORTTEXT" => TypeId::SHORTTEXT,
        "CLOB" => TypeId::CLOB,
        "NCLOB" => TypeId::NCLOB,
        "TEXT" => TypeId::TEXT,
        "BINARY" => TypeId::BINARY,
        "VARBINARY" => TypeId::VARBINARY,
        "BLOB" => TypeId::BLOB,
        "DATE" | "DAYDATE" => TypeId::DAYDATE,
        "TIME" | "SECONDTIME" => TypeId::SECONDTIME,
        "SECONDDATE" => TypeId::SECONDDATE,
        "TIMESTAMP" | "LONGDATE" => TypeId::LONGDATE,
        _ => return None,
    })
}

/// The engine type the scan binds a column declared as `type_name` to, or `None` when it is not known.
pub(crate) fn catalog_engine_type(type_name: &str, length: Option<i32>, scale: Option<i32>) -> Option<LogicalTypeId> {
    catalog_type_id(type_name, length, scale).map(engine_type)
}

/// One row of [`schema_columns_query`]. `column` is `None` for an object without column rows.
#[derive(Debug, Clone, Default)]
pub(crate) struct CatalogRow {
    pub object: String,
    pub column: Option<String>,
    pub position: Option<i32>,
    pub type_name: Option<String>,
    pub length: Option<i32>,
    pub scale: Option<i32>,
}

/// Every table and view of `schema`, each with its columns. Objects without column rows still come back (with NULL
/// columns), so a table missing from the result was created after it was read.
pub(crate) fn schema_columns_query(schema: &str) -> String {
    let schema = quote_literal(schema);
    format!(
        "SELECT T.TABLE_NAME, C.COLUMN_NAME, C.POSITION, C.DATA_TYPE_NAME, C.LENGTH, C.SCALE \
         FROM SYS.TABLES T LEFT JOIN SYS.TABLE_COLUMNS C \
         ON C.SCHEMA_NAME = T.SCHEMA_NAME AND C.TABLE_NAME = T.TABLE_NAME \
         WHERE T.SCHEMA_NAME = {schema} \
         UNION ALL \
         SELECT V.VIEW_NAME, C.COLUMN_NAME, C.POSITION, C.DATA_TYPE_NAME, C.LENGTH, C.SCALE \
         FROM SYS.VIEWS V LEFT JOIN SYS.VIEW_COLUMNS C \
         ON C.SCHEMA_NAME = V.SCHEMA_NAME AND C.VIEW_NAME = V.VIEW_NAME \
         WHERE V.SCHEMA_NAME = {schema} \
         ORDER BY 1, 3"
    )
}

/// Groups catalog rows into the columns of each object, in `POSITION` order.
pub(crate) fn group_rows(rows: impl IntoIterator<Item = CatalogRow>) -> SchemaColumns {
    type Positioned = Vec<(i32, String, LogicalTypeId)>;
    let mut objects: HashMap<String, Option<Positioned>> = HashMap::new();
    for row in rows {
        let columns = objects.entry(row.object).or_insert_with(|| Some(Vec::new()));
        let Some(name) = row.column else { continue };
        let declared = match (row.position, row.type_name.as_deref()) {
            (Some(position), Some(type_name)) => {
                catalog_engine_type(type_name, row.length, row.scale).map(|engine| (position, name, engine))
            }
            _ => None,
        };
        match (columns.as_mut(), declared) {
            (Some(list), Some(column)) => list.push(column),
            _ => *columns = None,
        }
    }
    objects
        .into_iter()
        .map(|(object, columns)| {
            let columns = columns.filter(|list| !list.is_empty()).map(|mut list| {
                list.sort_by_key(|(position, _, _)| *position);
                list.into_iter().map(|(_, name, engine)| (name, engine)).collect()
            });
            (object, columns)
        })
        .collect()
}

/// Reads the columns of every table and view of `schema` in one query.
pub fn load_schema_columns(connection: &HanaConnection, schema: &str) -> std::result::Result<SchemaColumns, String> {
    let version =
        connection.data_format_version_2().map_err(|e| format!("cannot read the data format version: {e}"))?;
    if version < CATALOG_DATA_FORMAT_VERSION {
        return Err(format!(
            "data format version {version} is below {CATALOG_DATA_FORMAT_VERSION}, column types are probed instead"
        ));
    }
    let result_set =
        connection.query(schema_columns_query(schema)).map_err(|e| format!("HANA column catalog query failed: {e}"))?;
    let mut rows = Vec::new();
    for row in result_set {
        let row = row.map_err(|e| format!("HANA column catalog row read failed: {e}"))?;
        let text = |i: usize| row[i].clone().try_into::<Option<String>>().ok().flatten();
        let int = |i: usize| row[i].clone().try_into::<Option<i32>>().ok().flatten();
        let Some(object) = text(0) else { continue };
        rows.push(CatalogRow {
            object,
            column: text(1),
            position: int(2),
            type_name: text(3),
            length: int(4),
            scale: int(5),
        });
    }
    Ok(group_rows(rows))
}

/// The row count of every table of `schema`. `M_TABLES` has one row per table (partitions summed), row and column
/// tables alike, and shows a user the tables it holds a privilege on, so a user who can read a table sees its count.
/// For a column table the count includes the rows of the delta store; it is an estimate for the optimizer only.
pub(crate) fn row_counts_query(schema: &str) -> String {
    format!(
        "SELECT TABLE_NAME, RECORD_COUNT FROM SYS.M_TABLES WHERE SCHEMA_NAME = {}",
        quote_literal(schema)
    )
}

/// The row counts of [`row_counts_query`]'s rows; a NULL or negative count is left out.
pub(crate) fn group_row_counts(rows: impl IntoIterator<Item = (String, Option<i64>)>) -> RowCounts {
    rows.into_iter()
        .filter_map(|(table, count)| Some((table, u64::try_from(count?).ok()?)))
        .collect()
}

/// Reads the row count of every table of `schema` in one query.
pub fn load_row_counts(connection: &HanaConnection, schema: &str) -> std::result::Result<RowCounts, String> {
    let result_set =
        connection.query(row_counts_query(schema)).map_err(|e| format!("HANA row count query failed: {e}"))?;
    let mut rows = Vec::new();
    for row in result_set {
        let row = row.map_err(|e| format!("HANA row count row read failed: {e}"))?;
        let Ok(Some(table)) = row[0].clone().try_into::<Option<String>>() else { continue };
        rows.push((table, row[1].clone().try_into::<Option<i64>>().ok().flatten()));
    }
    Ok(group_row_counts(rows))
}

/// Reads the columns of `schema`, and with `row_counts` the row counts of its tables. Row counts that cannot be read
/// leave the tables without an estimate; they never fail the load.
pub fn load_schema(
    connection: &HanaConnection,
    schema: &str,
    row_counts: bool,
) -> std::result::Result<SchemaCatalog, String> {
    let columns = load_schema_columns(connection, schema)?;
    let row_counts = if row_counts {
        load_row_counts(connection, schema).unwrap_or_else(|e| {
            HanaLogger::warn("CATALOG", &format!("tables of schema {schema} have no row-count estimate: {e}"));
            RowCounts::new()
        })
    } else {
        RowCounts::new()
    };
    Ok(SchemaCatalog { columns, row_counts })
}

/// `TREX_HANA_CARDINALITY`: whether attached tables carry a row-count estimate. Unset (or blank) and `on` turn it on,
/// `off` turns it off, in any case; anything else is off, and is reported once.
pub(crate) fn parse_cardinality_mode(raw: Option<&str>) -> (bool, bool) {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        None | Some("") | Some("on") => (true, true),
        Some("off") => (false, true),
        Some(_) => (false, false),
    }
}

/// [`parse_cardinality_mode`] of `TREX_HANA_CARDINALITY`, read once per process.
pub(crate) fn cardinality_enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| {
        let (enabled, recognised) = parse_cardinality_mode(std::env::var("TREX_HANA_CARDINALITY").ok().as_deref());
        if !recognised {
            HanaLogger::warn(
                "CATALOG",
                "TREX_HANA_CARDINALITY has an unrecognised value (accepted: on | off); row-count estimates are off",
            );
        }
        enabled
    })
}

/// How long a schema's column catalog is trusted. A table altered or recreated in HANA after its schema was read
/// would otherwise be declared with its old columns, and every query of it would fail until DETACH.
const SCHEMA_COLUMNS_TTL: Duration = Duration::from_secs(60);

#[derive(Clone)]
enum SchemaState {
    Loaded(Arc<SchemaCatalog>),
    Unavailable,
}

/// The catalog of each schema with the time it was read. The lock is held only to read or replace an entry, never
/// across a load: two callbacks asking for the same schema at once may both load it, and the later answer wins.
#[derive(Default)]
struct SchemaCache {
    schemas: Mutex<HashMap<String, (SchemaState, Instant)>>,
}

impl SchemaCache {
    fn get(&self, schema: &str, now: Instant) -> Option<SchemaState> {
        let schemas = self.schemas.lock().unwrap_or_else(|e| e.into_inner());
        let (state, loaded_at) = schemas.get(schema)?;
        (now.saturating_duration_since(*loaded_at) < SCHEMA_COLUMNS_TTL).then(|| state.clone())
    }

    fn store(&self, schema: &str, state: SchemaState, now: Instant) {
        self.schemas.lock().unwrap_or_else(|e| e.into_inner()).insert(schema.to_owned(), (state, now));
    }

    fn load<F>(&self, schema: &str, now: Instant, load: &F) -> Option<Arc<SchemaCatalog>>
    where
        F: Fn(&str) -> std::result::Result<SchemaCatalog, String>,
    {
        match load(schema) {
            Ok(catalog) => {
                let catalog = Arc::new(catalog);
                self.store(schema, SchemaState::Loaded(catalog.clone()), now);
                Some(catalog)
            }
            Err(e) => {
                HanaLogger::warn("CATALOG", &format!("columns of schema {schema} are probed per table: {e}"));
                None
            }
        }
    }

    /// The declared columns and row count of `schema.table` at `now`. A schema is loaded on first use and again once
    /// its entry is older than [`SCHEMA_COLUMNS_TTL`]; a table missing from an entry loaded earlier reloads the schema
    /// once. A schema whose load failed is not retried until its entry expires.
    fn table<F>(&self, schema: &str, table: &str, now: Instant, load: F) -> TableInfo
    where
        F: Fn(&str) -> std::result::Result<SchemaCatalog, String>,
    {
        let catalog = match self.get(schema, now) {
            Some(SchemaState::Unavailable) => return TableInfo::default(),
            Some(SchemaState::Loaded(catalog)) => catalog,
            None => {
                let Some(catalog) = self.load(schema, now, &load) else {
                    self.store(schema, SchemaState::Unavailable, now);
                    return TableInfo::default();
                };
                return catalog.table(table).unwrap_or_default();
            }
        };
        if let Some(info) = catalog.table(table) {
            return info;
        }
        self.load(schema, now, &load).and_then(|catalog| catalog.table(table)).unwrap_or_default()
    }
}

/// The `WRITABLE` ATTACH option: `None` when it was not given (read-only), `Some(None)` for SQL NULL, otherwise its
/// text.
fn parse_writable(value: Option<Option<&str>>) -> Result<bool> {
    match value {
        None => Ok(false),
        Some(Some(v)) if v.eq_ignore_ascii_case("true") => Ok(true),
        Some(Some(v)) if v.eq_ignore_ascii_case("false") => Ok(false),
        Some(Some(v)) => Err(NeoError::invalid_input(format!(
            "HANA ATTACH option WRITABLE must be true or false, got \"{v}\""
        ))),
        Some(None) => Err(NeoError::invalid_input(
            "HANA ATTACH option WRITABLE must be true or false, got NULL",
        )),
    }
}

fn require_writable(catalog: &HanaCatalog) -> Result<()> {
    if catalog.writable {
        Ok(())
    } else {
        Err(NeoError::invalid_input(
            "Cannot modify HANA database: it was attached read-only (ATTACH ... (TYPE hana, WRITABLE true) to allow \
             INSERT and DELETE)",
        ))
    }
}

fn neo_error(error: Box<dyn Error>) -> NeoError {
    NeoError::invalid_input(error.to_string())
}

pub(crate) fn quote_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

pub(crate) fn quote_identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

/// The query that reads one table, as passed to `trex_hana_scan`.
pub fn scan_query(schema: &str, table: &str) -> String {
    format!("SELECT * FROM {}.{}", quote_identifier(schema), quote_identifier(table))
}

/// The schemas the catalog lists. HANA's own schemas (owned by SYS or a `_SYS_*` user) are left out: they hold
/// thousands of monitoring views, many of which cannot be read without predicates or hold unsupported types, so a
/// catalog-wide listing (information_schema, duckdb_tables(), a JDBC getTables) would probe every one of them.
const LIST_SCHEMAS_QUERY: &str = "SELECT SCHEMA_NAME FROM SYS.SCHEMAS \
     WHERE HAS_PRIVILEGES = 'TRUE' \
     AND SCHEMA_OWNER <> 'SYS' AND SCHEMA_OWNER NOT LIKE '\\_SYS\\_%' ESCAPE '\\' \
     ORDER BY SCHEMA_NAME";

/// The schema names of a `SCHEMAS` option: comma-separated, surrounding whitespace ignored.
fn parse_schemas(value: &str) -> Result<Vec<String>> {
    let names: Vec<String> = value
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect();
    if names.is_empty() {
        return Err(NeoError::invalid_input("HANA ATTACH option SCHEMAS lists no schema"));
    }
    Ok(names)
}

/// The query listing the catalog's schemas: the listed ones the user can read, or every non-system one.
pub(crate) fn list_schemas_query(schemas: Option<&[String]>) -> String {
    match schemas {
        None => LIST_SCHEMAS_QUERY.to_owned(),
        Some(names) => format!(
            "SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE HAS_PRIVILEGES = 'TRUE' AND SCHEMA_NAME IN ({}) \
             ORDER BY SCHEMA_NAME",
            names.iter().map(|name| quote_literal(name)).collect::<Vec<_>>().join(", ")
        ),
    }
}

/// The query listing the tables and views of `schema`, in the order the catalog reports them. The engine keeps the
/// first of names that differ only in case and binds every spelling of the name to it, so this order decides which
/// of HANA's case twins a DuckDB name reads (see `hana_engine_listing`).
pub(crate) fn list_tables_query(schema: &str) -> String {
    let schema = quote_literal(schema);
    format!(
        "SELECT TABLE_NAME FROM SYS.TABLES WHERE SCHEMA_NAME = {schema} \
         UNION SELECT VIEW_NAME FROM SYS.VIEWS WHERE SCHEMA_NAME = {schema} ORDER BY 1"
    )
}

/// Runs a one-column query and reports every non-NULL string it returns; returns them in that order. The engine
/// takes the names only when the callback succeeds, so they are recorded (`hana_engine_listing`) only then.
fn list_names(url: &str, query: &str, names: &NameList<'_>) -> Result<Vec<String>> {
    let connection = safe_hana_connect(url.to_owned()).map_err(neo_error)?;
    let rows = connection
        .query(query)
        .map_err(|e| NeoError::invalid_input(format!("HANA catalog query failed: {e}")))?;
    let mut reported = Vec::new();
    for row in rows {
        let row = row.map_err(|e| NeoError::invalid_input(format!("HANA catalog row read failed: {e}")))?;
        if let Ok(Some(name)) = row[0].clone().try_into::<Option<String>>() {
            names.add(&name)?;
            reported.push(name);
        }
    }
    Ok(reported)
}

/// What the attached catalog's callbacks tell the engine when it looks up `schema.table` for each of `tables`
/// (schema listing, table listing, bind), recorded for the registration without an engine. For tests against a live
/// HANA only.
pub(crate) fn list_and_bind_like_the_engine(
    alias: &str,
    generation: u64,
    url: &str,
    schema: &str,
    tables: &[&str],
) -> std::result::Result<(), String> {
    use crate::hana_engine_listing as listing;
    let connection = safe_hana_connect(url.to_owned()).map_err(|e| e.to_string())?;
    let names = |query: &str| -> std::result::Result<Vec<String>, String> {
        let rows = connection.query(query).map_err(|e| e.to_string())?;
        let mut names = Vec::new();
        for row in rows {
            let row = row.map_err(|e| e.to_string())?;
            if let Ok(Some(name)) = row[0].clone().try_into::<Option<String>>() {
                names.push(name);
            }
        }
        Ok(names)
    };
    listing::record_schemas(alias, generation, &names(&list_schemas_query(None))?);
    let Some(listing::Spelling::Bound(schema)) = listing::schema(alias, generation, schema) else {
        return Err("schema not listed, or ambiguous".to_owned());
    };
    listing::record_tables(alias, generation, &schema, &names(&list_tables_query(&schema))?);
    let columns = load_schema_columns(&connection, &schema)?;
    for table in tables {
        let Some(listing::Spelling::Bound(table)) = listing::table(alias, generation, &schema, table) else {
            return Err("table not listed, or ambiguous".to_owned());
        };
        let declared = columns.get(&table).cloned().flatten().unwrap_or_default();
        listing::record_columns(alias, generation, &schema, &table, declared.into_iter().map(|(name, _)| name).collect());
    }
    Ok(())
}

impl<const WRITES: bool> StorageExtensionCallbacks for HanaStorage<WRITES> {
    type Catalog = HanaCatalog;

    const WRITABLE: bool = WRITES;

    fn attach(&self, context: &Context, info: &AttachInfo<'_>) -> Result<HanaCatalog> {
        let mut url = info.path()?.to_owned();
        let mut secret = None;
        let mut writable = false;
        let mut schemas = None;
        let mut default_schema = None;
        for (name, value) in info.options()? {
            match name.as_str() {
                "schema" => {
                    let schema = String::from_value(&value)?.unwrap_or_default();
                    if schema.is_empty() {
                        return Err(NeoError::invalid_input("HANA ATTACH option SCHEMA cannot be empty"));
                    }
                    info.set_default_schema(&schema)?;
                    default_schema = Some(schema);
                }
                "schemas" => {
                    schemas = Some(parse_schemas(&String::from_value(&value)?.unwrap_or_default())?);
                }
                "writable" => {
                    let text = context
                        .value_cast(&value, &String::logical_type(context)?)?
                        .get::<String>()?;
                    writable = parse_writable(Some(text.as_deref()))?;
                    if writable && !WRITES {
                        return Err(NeoError::invalid_input(
                            "HANA ATTACH option WRITABLE true needs an engine that supports INSERT and DELETE on \
                             attached databases",
                        ));
                    }
                }
                "secret" => {
                    secret = Some(String::from_value(&value)?.unwrap_or_default());
                }
                other => {
                    return Err(NeoError::invalid_input(format!(
                        "Unrecognized option for HANA ATTACH \"{other}\" (supported: SCHEMA, SCHEMAS, WRITABLE, SECRET)"
                    )));
                }
            }
        }
        if let Some(name) = secret {
            url = crate::hana_secrets::url_for_attach(&url, &name).map_err(|e| neo_error(e))?;
        }
        validate_hana_connection(&url).map_err(neo_error)?;
        // Connect now so bad credentials fail the ATTACH rather than the first query.
        safe_hana_connect(url.clone()).map_err(neo_error)?;
        let alias = info.name()?.to_owned();
        let generation = crate::hana_attach_registry::register(&alias, &url, default_schema.as_deref(), schemas.as_deref());
        Ok(HanaCatalog {
            url,
            tables: SchemaCache::default(),
            writable,
            schemas,
            registration: Some((alias, generation)),
        })
    }

    fn list_schemas(&self, _context: &Context, catalog: &HanaCatalog, names: &NameList<'_>) -> Result<()> {
        let reported = list_names(&catalog.url, &list_schemas_query(catalog.schemas.as_deref()), names)?;
        // Record before returning: the engine merges the report only after this callback returns, and that order is
        // load-bearing (see hana_engine_listing).
        if let Some((alias, generation)) = &catalog.registration {
            crate::hana_engine_listing::record_schemas(alias, *generation, &reported);
        }
        Ok(())
    }

    fn list_tables(&self, _context: &Context, catalog: &HanaCatalog, schema: &str, names: &NameList<'_>) -> Result<()> {
        let reported = list_names(&catalog.url, &list_tables_query(schema), names)?;
        // Record before returning: the engine merges the report only after this callback returns, and that order is
        // load-bearing (see hana_engine_listing).
        if let Some((alias, generation)) = &catalog.registration {
            crate::hana_engine_listing::record_tables(alias, *generation, schema, &reported);
        }
        Ok(())
    }

    fn bind_table(
        &self,
        context: &Context,
        catalog: &HanaCatalog,
        schema: &str,
        table: &str,
        bind: &TableBind<'_>,
    ) -> Result<()> {
        bind.set_function_name("trex_hana_scan")?;
        bind.add_parameter(scan_query(schema, table).as_str().value(context)?)?;
        bind.add_parameter(catalog.url.as_str().value(context)?)?;
        let with_row_counts = cardinality_enabled();
        let info = catalog.tables.table(schema, table, Instant::now(), |schema| {
            let connection = safe_hana_connect(catalog.url.clone()).map_err(|e| e.to_string())?;
            load_schema(&connection, schema, with_row_counts)
        });
        if let Some(rows) = info.row_count {
            bind.add_parameter_with_name("cardinality", rows.to_string().as_str().value(context)?)?;
        }
        let columns = info.columns.unwrap_or_default();
        for (name, engine) in &columns {
            bind.add_column(name, &context.logical_type_create_from_id(*engine, Parameters::None)?)?;
        }
        if let Some((alias, generation)) = &catalog.registration {
            let names = columns.into_iter().map(|(name, _)| name).collect();
            crate::hana_engine_listing::record_columns(alias, *generation, schema, table, names);
        }
        Ok(())
    }

    fn insert(&self, _context: &Context, catalog: &HanaCatalog, info: &InsertInfo<'_>) -> Result<Box<dyn InsertSink>> {
        require_writable(catalog)?;
        hana_write::begin_insert(&catalog.url, info)
    }

    fn delete(&self, _context: &Context, catalog: &HanaCatalog, info: &DeleteInfo<'_>) -> Result<u64> {
        require_writable(catalog)?;
        hana_write::delete(&catalog.url, info)
    }
}

pub fn register(ext: &Extension) -> std::result::Result<(), Box<dyn Error>> {
    // An engine without the storage extension API (e.g. upstream DuckDB) hands over a shorter function table, so
    // calling into it would jump through garbage: leave ATTACH out instead.
    // The same holds for the write API, which came later: without it only the read callbacks are registered.
    if !engine_exports(&[c"duckdb_v2_storage_extension_create"]) {
        return Ok(());
    }
    if engine_exports(&[
        c"duckdb_v2_storage_extension_set_insert",
        c"duckdb_v2_storage_extension_set_delete",
    ]) {
        StorageExtensionBuilder::new(HanaStorage::<true>).register(ext, "hana")?;
    } else {
        StorageExtensionBuilder::new(HanaStorage::<false>).register(ext, "hana")?;
    }
    Ok(())
}

/// Whether the engine binary exports every one of `symbols`, found through the shared object holding the static
/// library version string. Uses only functions every v2 engine has.
#[cfg(unix)]
fn engine_exports(symbols: &[&std::ffi::CStr]) -> bool {
    use duckdb_neo::ffi;
    use std::ptr::null_mut;

    let mut version = ffi::duckdb_v2_str { ptr: std::ptr::null(), len: 0 };
    let rc = unsafe { ffi::duckdb_v2_library_version(&mut version, null_mut()) };
    if rc != ffi::DUCKDB_V2_ERROR::DUCKDB_V2_ERROR_NONE || version.ptr.is_null() {
        return false;
    }
    unsafe {
        let mut info: libc::Dl_info = std::mem::zeroed();
        if libc::dladdr(version.ptr as *const libc::c_void, &mut info) == 0 || info.dli_fname.is_null() {
            return false;
        }
        let mut handle = libc::dlopen(info.dli_fname, libc::RTLD_LAZY | libc::RTLD_NOLOAD);
        if handle.is_null() {
            // The main executable is not addressable by path on every platform.
            handle = libc::dlopen(std::ptr::null(), libc::RTLD_LAZY);
        }
        if handle.is_null() {
            return false;
        }
        let found = symbols
            .iter()
            .all(|symbol| !libc::dlsym(handle, symbol.as_ptr()).is_null());
        libc::dlclose(handle);
        found
    }
}

#[cfg(not(unix))]
fn engine_exports(_symbols: &[&std::ffi::CStr]) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn scan_query_quotes_identifiers() {
        assert_eq!(scan_query("CDM", "PERSON"), r#"SELECT * FROM "CDM"."PERSON""#);
        assert_eq!(scan_query("a\"b", "t"), r#"SELECT * FROM "a""b"."t""#);
    }

    #[test]
    fn list_schemas_query_leaves_out_system_schemas() {
        assert_eq!(
            LIST_SCHEMAS_QUERY,
            r"SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE HAS_PRIVILEGES = 'TRUE' AND SCHEMA_OWNER <> 'SYS' AND SCHEMA_OWNER NOT LIKE '\_SYS\_%' ESCAPE '\' ORDER BY SCHEMA_NAME"
        );
    }

    #[test]
    fn schemas_option_limits_the_listed_schemas() {
        assert_eq!(list_schemas_query(None), LIST_SCHEMAS_QUERY);
        let names = parse_schemas(" CDM_A, VOCAB ,O'B,").unwrap();
        assert_eq!(names, ["CDM_A", "VOCAB", "O'B"]);
        assert_eq!(
            list_schemas_query(Some(names.as_slice())),
            "SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE HAS_PRIVILEGES = 'TRUE' AND SCHEMA_NAME IN ('CDM_A', 'VOCAB', \
             'O''B') ORDER BY SCHEMA_NAME"
        );
        assert_eq!(parse_schemas(" , ").unwrap_err().message, "HANA ATTACH option SCHEMAS lists no schema");
    }

    #[test]
    fn writable_option_parsing() {
        assert!(!parse_writable(None).unwrap());
        assert!(parse_writable(Some(Some("true"))).unwrap());
        assert!(parse_writable(Some(Some("TRUE"))).unwrap());
        assert!(!parse_writable(Some(Some("false"))).unwrap());
        assert_eq!(
            parse_writable(Some(Some("yes"))).unwrap_err().message,
            "HANA ATTACH option WRITABLE must be true or false, got \"yes\""
        );
        assert!(parse_writable(Some(Some(""))).is_err());
        assert_eq!(
            parse_writable(Some(None)).unwrap_err().message,
            "HANA ATTACH option WRITABLE must be true or false, got NULL"
        );
    }

    #[test]
    fn read_only_catalog_rejects_writes() {
        let read_only = HanaCatalog {
            url: String::new(),
            tables: SchemaCache::default(),
            writable: false,
            schemas: None,
            registration: None,
        };
        assert_eq!(
            require_writable(&read_only).unwrap_err().message,
            "Cannot modify HANA database: it was attached read-only (ATTACH ... (TYPE hana, WRITABLE true) to allow \
             INSERT and DELETE)"
        );
        let writable = HanaCatalog {
            url: String::new(),
            tables: SchemaCache::default(),
            writable: true,
            schemas: None,
            registration: None,
        };
        assert!(require_writable(&writable).is_ok());
    }

    #[test]
    fn dropping_a_catalog_ends_only_its_own_registration() {
        let catalog = |alias: &str, url: &str| {
            let generation = crate::hana_attach_registry::register(alias, url, None, None);
            HanaCatalog {
                url: url.to_owned(),
                tables: SchemaCache::default(),
                writable: false,
                schemas: None,
                registration: Some((alias.to_owned(), generation)),
            }
        };
        let old = catalog("drop_test", "hdbsql://u:p@old:30015/HDB");
        let new = catalog("drop_test", "hdbsql://u:p@new:30015/HDB");
        // ATTACH OR REPLACE: the replaced database's state goes away after the new one is registered.
        drop(old);
        assert_eq!(crate::hana_attach_registry::lookup("drop_test").unwrap().url, "hdbsql://u:p@new:30015/HDB");
        // DETACH.
        drop(new);
        assert_eq!(crate::hana_attach_registry::lookup("drop_test"), None);
    }

    #[test]
    fn quote_literal_escapes() {
        assert_eq!(quote_literal("O'Brien"), "'O''Brien'");
    }

    /// A catalog type name with its LENGTH and SCALE, the wire types the scan may see for it, and the engine type.
    type CoveredType = (&'static str, Option<i32>, Option<i32>, Vec<TypeId>, LogicalTypeId);

    fn covered_types() -> Vec<CoveredType> {
        use LogicalTypeId::*;
        vec![
            ("BOOLEAN", None, None, vec![TypeId::BOOLEAN], Boolean),
            ("TINYINT", None, None, vec![TypeId::TINYINT], SmallInt),
            ("SMALLINT", None, None, vec![TypeId::SMALLINT], SmallInt),
            ("INTEGER", None, None, vec![TypeId::INT], Integer),
            ("BIGINT", None, None, vec![TypeId::BIGINT], BigInt),
            ("REAL", None, None, vec![TypeId::REAL], Float),
            ("DOUBLE", None, None, vec![TypeId::DOUBLE], Double),
            ("DECIMAL", Some(10), Some(2), vec![TypeId::FIXED8, TypeId::DECIMAL], Double),
            ("DECIMAL", Some(18), Some(0), vec![TypeId::FIXED8, TypeId::DECIMAL], Double),
            ("DECIMAL", Some(28), Some(4), vec![TypeId::FIXED12, TypeId::DECIMAL], Double),
            ("DECIMAL", Some(38), Some(10), vec![TypeId::FIXED16, TypeId::DECIMAL], Double),
            ("DECIMAL", Some(34), None, vec![TypeId::DECIMAL], Double),
            ("SMALLDECIMAL", Some(16), None, vec![TypeId::DECIMAL], Double),
            ("CHAR", Some(1), None, vec![TypeId::CHAR], Varchar),
            ("VARCHAR", Some(50), None, vec![TypeId::VARCHAR, TypeId::NVARCHAR, TypeId::STRING], Varchar),
            ("NCHAR", Some(1), None, vec![TypeId::NCHAR], Varchar),
            ("NVARCHAR", Some(50), None, vec![TypeId::NVARCHAR, TypeId::NSTRING], Varchar),
            ("ALPHANUM", Some(10), None, vec![TypeId::ALPHANUM, TypeId::NVARCHAR], Varchar),
            ("SHORTTEXT", Some(10), None, vec![TypeId::SHORTTEXT, TypeId::NVARCHAR], Varchar),
            ("CLOB", None, None, vec![TypeId::CLOB], Varchar),
            ("NCLOB", None, None, vec![TypeId::NCLOB], Varchar),
            ("TEXT", None, None, vec![TypeId::TEXT, TypeId::NCLOB], Varchar),
            ("BINARY", Some(16), None, vec![TypeId::BINARY], Blob),
            ("VARBINARY", Some(16), None, vec![TypeId::VARBINARY], Blob),
            ("BLOB", None, None, vec![TypeId::BLOB, TypeId::BLOCATOR], Blob),
            ("DATE", None, None, vec![TypeId::DAYDATE], Varchar),
            ("DAYDATE", None, None, vec![TypeId::DAYDATE], Varchar),
            ("TIME", None, None, vec![TypeId::SECONDTIME], Varchar),
            ("SECONDTIME", None, None, vec![TypeId::SECONDTIME], Varchar),
            ("SECONDDATE", None, None, vec![TypeId::SECONDDATE], Varchar),
            ("TIMESTAMP", Some(27), Some(7), vec![TypeId::LONGDATE], Varchar),
            ("LONGDATE", None, None, vec![TypeId::LONGDATE], Varchar),
        ]
    }

    #[test]
    fn catalog_types_match_the_scan() {
        for (name, length, scale, wire_types, expected) in covered_types() {
            let wire = catalog_type_id(name, length, scale).unwrap_or_else(|| panic!("{name} is not mapped"));
            assert!(wire_types.contains(&wire), "{name}: wire type {wire:?} not in {wire_types:?}");
            for wire in wire_types {
                assert_eq!(engine_type(wire), expected, "{name} sent as {wire:?}");
            }
            assert_eq!(catalog_engine_type(name, length, scale), Some(expected), "{name}");
        }
    }

    #[test]
    fn every_scan_type_is_covered_or_wire_only() {
        let covered: Vec<TypeId> = covered_types()
            .into_iter()
            .filter_map(|(name, length, scale, _, _)| catalog_type_id(name, length, scale))
            .collect();
        // Transport forms that never appear as a declared DATA_TYPE_NAME; covered through the names above.
        let wire_only = [
            TypeId::STRING,
            TypeId::NSTRING,
            TypeId::BLOCATOR,
            TypeId::BSTRING,
            TypeId::FIXED8,
            TypeId::FIXED12,
            TypeId::FIXED16,
        ];
        // Declared types whose wire type is not certain; left to the scan's own bind.
        let fallback = [TypeId::BINTEXT, TypeId::GEOMETRY, TypeId::POINT];
        let all = [
            TypeId::TINYINT,
            TypeId::SMALLINT,
            TypeId::INT,
            TypeId::BIGINT,
            TypeId::DECIMAL,
            TypeId::REAL,
            TypeId::DOUBLE,
            TypeId::CHAR,
            TypeId::VARCHAR,
            TypeId::NCHAR,
            TypeId::NVARCHAR,
            TypeId::BINARY,
            TypeId::VARBINARY,
            TypeId::CLOB,
            TypeId::NCLOB,
            TypeId::BLOB,
            TypeId::BOOLEAN,
            TypeId::STRING,
            TypeId::NSTRING,
            TypeId::BLOCATOR,
            TypeId::BSTRING,
            TypeId::TEXT,
            TypeId::SHORTTEXT,
            TypeId::BINTEXT,
            TypeId::ALPHANUM,
            TypeId::LONGDATE,
            TypeId::SECONDDATE,
            TypeId::DAYDATE,
            TypeId::SECONDTIME,
            TypeId::GEOMETRY,
            TypeId::POINT,
            TypeId::FIXED8,
            TypeId::FIXED12,
            TypeId::FIXED16,
        ];
        for id in all {
            assert!(
                covered.contains(&id) || wire_only.contains(&id) || fallback.contains(&id),
                "{id:?} is neither declared, wire-only nor a fallback"
            );
        }
    }

    #[test]
    fn uncertain_types_fall_back() {
        for name in [
            "ST_GEOMETRY",
            "ST_POINT",
            "BINTEXT",
            "FLOAT",
            "ARRAY",
            "INTEGER ARRAY",
            "TABLE",
            "MY_STRUCTURED_TYPE",
            "integer",
            "",
        ] {
            assert_eq!(catalog_type_id(name, Some(10), Some(2)), None, "{name}");
        }
    }

    fn row(object: &str, column: &str, position: i32, type_name: &str) -> CatalogRow {
        CatalogRow {
            object: object.into(),
            column: Some(column.into()),
            position: Some(position),
            type_name: Some(type_name.into()),
            length: None,
            scale: None,
        }
    }

    #[test]
    fn group_rows_orders_columns_by_position() {
        let columns = group_rows(vec![
            row("PERSON", "BIRTH", 3, "DATE"),
            row("CONCEPT", "CONCEPT_ID", 1, "INTEGER"),
            row("PERSON", "PERSON_ID", 1, "BIGINT"),
            row("PERSON", "GENDER", 2, "NVARCHAR"),
        ]);
        assert_eq!(
            columns["PERSON"],
            Some(vec![
                ("PERSON_ID".to_string(), LogicalTypeId::BigInt),
                ("GENDER".to_string(), LogicalTypeId::Varchar),
                ("BIRTH".to_string(), LogicalTypeId::Varchar),
            ])
        );
        assert_eq!(columns["CONCEPT"], Some(vec![("CONCEPT_ID".to_string(), LogicalTypeId::Integer)]));
    }

    #[test]
    fn group_rows_leaves_unknown_tables_to_the_scan() {
        let columns = group_rows(vec![
            row("SHAPES", "ID", 1, "INTEGER"),
            row("SHAPES", "SHAPE", 2, "ST_GEOMETRY"),
            row("SHAPES", "NAME", 3, "NVARCHAR"),
            CatalogRow { object: "BROKEN_VIEW".into(), ..Default::default() },
            CatalogRow { position: None, ..row("NO_POSITION", "A", 1, "INTEGER") },
        ]);
        assert_eq!(columns.len(), 3);
        assert_eq!(columns["SHAPES"], None);
        assert_eq!(columns["BROKEN_VIEW"], None);
        assert_eq!(columns["NO_POSITION"], None);
    }

    fn schema_with(tables: &[&str]) -> SchemaCatalog {
        let columns =
            tables.iter().map(|t| (t.to_string(), Some(vec![("ID".to_string(), LogicalTypeId::Integer)]))).collect();
        SchemaCatalog { columns, row_counts: RowCounts::new() }
    }

    #[test]
    fn cache_loads_a_schema_once() {
        let cache = SchemaCache::default();
        let now = Instant::now();
        let loads = Cell::new(0);
        let load = |_: &str| {
            loads.set(loads.get() + 1);
            Ok(schema_with(&["A", "B"]))
        };
        assert!(cache.table("S", "A", now, load).columns.is_some());
        assert!(cache.table("S", "B", now, load).columns.is_some());
        assert_eq!(loads.get(), 1);
        assert!(cache.table("T", "A", now, load).columns.is_some());
        assert_eq!(loads.get(), 2);
    }

    #[test]
    fn cache_miss_reloads_once() {
        let cache = SchemaCache::default();
        let now = Instant::now();
        let loads = Cell::new(0);
        let load = |_: &str| {
            loads.set(loads.get() + 1);
            Ok(if loads.get() == 1 { schema_with(&["A"]) } else { schema_with(&["A", "NEW"]) })
        };
        assert!(cache.table("S", "A", now, load).columns.is_some());
        assert!(cache.table("S", "NEW", now, load).columns.is_some());
        assert_eq!(loads.get(), 2);
        assert!(cache.table("S", "NEW", now, load).columns.is_some());
        assert_eq!(loads.get(), 2);
        assert!(cache.table("S", "GONE", now, load).columns.is_none());
        assert_eq!(loads.get(), 3);
    }

    #[test]
    fn cache_does_not_reload_a_table_missing_from_a_fresh_load() {
        let cache = SchemaCache::default();
        let now = Instant::now();
        let loads = Cell::new(0);
        let load = |_: &str| {
            loads.set(loads.get() + 1);
            Ok(schema_with(&["A"]))
        };
        assert!(cache.table("S", "MISSING", now, load).columns.is_none());
        assert_eq!(loads.get(), 1);
    }

    #[test]
    fn cache_does_not_retry_a_schema_that_failed() {
        let cache = SchemaCache::default();
        let now = Instant::now();
        let loads = Cell::new(0);
        let load = |_: &str| {
            loads.set(loads.get() + 1);
            Err("insufficient privilege".to_string())
        };
        assert!(cache.table("S", "A", now, load).columns.is_none());
        assert!(cache.table("S", "B", now, load).columns.is_none());
        assert_eq!(loads.get(), 1);
    }

    #[test]
    fn cache_keeps_a_loaded_schema_when_a_reload_fails() {
        let cache = SchemaCache::default();
        let now = Instant::now();
        let loads = Cell::new(0);
        let load = |_: &str| {
            loads.set(loads.get() + 1);
            if loads.get() == 1 { Ok(schema_with(&["A"])) } else { Err("connection lost".to_string()) }
        };
        assert!(cache.table("S", "A", now, load).columns.is_some());
        assert!(cache.table("S", "NEW", now, load).columns.is_none());
        assert!(cache.table("S", "A", now, load).columns.is_some());
        assert_eq!(loads.get(), 2);
    }

    #[test]
    fn cache_reloads_an_expired_schema_once() {
        let cache = SchemaCache::default();
        let loads = Cell::new(0);
        let load = |_: &str| {
            loads.set(loads.get() + 1);
            Ok(schema_with(&["A", "B"]))
        };
        let start = Instant::now();
        assert!(cache.table("S", "A", start, load).columns.is_some());
        let fresh = start + SCHEMA_COLUMNS_TTL - Duration::from_secs(1);
        assert!(cache.table("S", "B", fresh, load).columns.is_some());
        assert_eq!(loads.get(), 1);
        let expired = start + SCHEMA_COLUMNS_TTL;
        assert!(cache.table("S", "A", expired, load).columns.is_some());
        assert!(cache.table("S", "B", expired, load).columns.is_some());
        assert_eq!(loads.get(), 2);
        assert!(cache.table("S", "NEW", expired, load).columns.is_none());
        assert_eq!(loads.get(), 3);
    }

    #[test]
    fn cache_retries_a_failed_schema_once_it_expires() {
        let cache = SchemaCache::default();
        let loads = Cell::new(0);
        let load = |_: &str| {
            loads.set(loads.get() + 1);
            if loads.get() == 1 { Err("connection lost".to_string()) } else { Ok(schema_with(&["A"])) }
        };
        let start = Instant::now();
        assert!(cache.table("S", "A", start, load).columns.is_none());
        assert!(cache.table("S", "A", start + Duration::from_secs(1), load).columns.is_none());
        assert_eq!(loads.get(), 1);
        assert!(cache.table("S", "A", start + SCHEMA_COLUMNS_TTL, load).columns.is_some());
        assert_eq!(loads.get(), 2);
    }

    #[test]
    fn cache_keeps_row_counts_with_the_columns() {
        let cache = SchemaCache::default();
        let now = Instant::now();
        let loads = Cell::new(0);
        let load = |_: &str| {
            loads.set(loads.get() + 1);
            let mut catalog = schema_with(&["BIG", "SMALL", "VIEW"]);
            catalog.row_counts = RowCounts::from([("BIG".to_string(), 11_388_858), ("SMALL".to_string(), 3)]);
            Ok(catalog)
        };
        assert_eq!(cache.table("S", "BIG", now, load).row_count, Some(11_388_858));
        assert_eq!(cache.table("S", "SMALL", now, load).row_count, Some(3));
        let view = cache.table("S", "VIEW", now, load);
        assert!(view.columns.is_some());
        assert_eq!(view.row_count, None);
        assert_eq!(loads.get(), 1);
        assert_eq!(cache.table("S", "GONE", now, load), TableInfo::default());
    }

    #[test]
    fn row_counts_skip_null_and_negative_counts() {
        let counts = group_row_counts(vec![
            ("CONCEPT".to_string(), Some(11_388_858)),
            ("EMPTY".to_string(), Some(0)),
            ("UNKNOWN".to_string(), None),
            ("BROKEN".to_string(), Some(-1)),
        ]);
        assert_eq!(counts, RowCounts::from([("CONCEPT".to_string(), 11_388_858), ("EMPTY".to_string(), 0)]));
    }

    #[test]
    fn row_counts_query_reads_one_schema() {
        assert_eq!(
            row_counts_query("O'S"),
            "SELECT TABLE_NAME, RECORD_COUNT FROM SYS.M_TABLES WHERE SCHEMA_NAME = 'O''S'"
        );
    }

    #[test]
    fn cardinality_mode_parsing() {
        for on in [None, Some(""), Some("  "), Some("on"), Some(" ON ")] {
            assert_eq!(parse_cardinality_mode(on), (true, true), "{on:?}");
        }
        assert_eq!(parse_cardinality_mode(Some("off")), (false, true));
        assert_eq!(parse_cardinality_mode(Some("Off")), (false, true));
        for typo in ["true", "1", "yes", "onn"] {
            assert_eq!(parse_cardinality_mode(Some(typo)), (false, false), "{typo}");
        }
    }

    #[test]
    fn schema_columns_query_reads_tables_and_views_of_one_schema() {
        let query = schema_columns_query("O'S");
        assert!(query.contains("WHERE T.SCHEMA_NAME = 'O''S'"));
        assert!(query.contains("WHERE V.SCHEMA_NAME = 'O''S'"));
        assert!(query.contains("SYS.TABLE_COLUMNS"));
        assert!(query.contains("SYS.VIEW_COLUMNS"));
        assert!(query.ends_with("ORDER BY 1, 3"));
        assert!(!query.contains("  "));
    }
}
