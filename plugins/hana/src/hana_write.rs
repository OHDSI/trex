//! INSERT and DELETE against tables of a catalog attached with `WRITABLE true`.

use duckdb_neo::{
    Error as NeoError, Result,
    connection::Context,
    data_chunk::DataChunkRef,
    logical_type::LogicalTypeID as LogicalTypeId,
    storage_extension::{DeleteInfo, InsertInfo, InsertSink},
    types::BlobValue,
};
use hdbconnect::{HdbValue, PreparedStatement, TypeId};
use std::error::Error;
use std::panic::{self, AssertUnwindSafe};

use crate::HanaConnection;
use crate::hana_catalog::{quote_identifier, quote_literal};
use crate::hana_materialize::coerce_to_target;
use crate::hana_scan::{HanaError, safe_hana_connect};
use crate::v2_util::exec_error;

fn table_name(schema: &str, table: &str) -> String {
    format!("{}.{}", quote_identifier(schema), quote_identifier(table))
}

pub(crate) fn insert_sql(schema: &str, table: &str, columns: &[String]) -> String {
    let names: Vec<String> = columns.iter().map(|c| quote_identifier(c)).collect();
    let placeholders = vec!["?"; columns.len()].join(", ");
    format!(
        "INSERT INTO {} ({}) VALUES ({})",
        table_name(schema, table),
        names.join(", "),
        placeholders
    )
}

pub(crate) fn delete_sql(schema: &str, table: &str, predicate: &str) -> String {
    let statement = format!("DELETE FROM {}", table_name(schema, table));
    if predicate.is_empty() {
        statement
    } else {
        format!("{statement} WHERE {predicate}")
    }
}

fn schema_candidates_query(schema: &str) -> String {
    format!(
        "SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE UPPER(SCHEMA_NAME) = UPPER({})",
        quote_literal(schema)
    )
}

fn object_candidates_query(schema: &str, table: &str) -> String {
    let schema = quote_literal(schema);
    let table = quote_literal(table);
    format!(
        "SELECT TABLE_NAME, 'TABLE' FROM SYS.TABLES WHERE SCHEMA_NAME = {schema} AND UPPER(TABLE_NAME) = UPPER({table}) \
         UNION ALL SELECT VIEW_NAME, 'VIEW' FROM SYS.VIEWS WHERE SCHEMA_NAME = {schema} AND UPPER(VIEW_NAME) = UPPER({table})"
    )
}

/// Decides whether `wanted` is the only spelling of a name, given every name HANA returned for
/// `UPPER(name) = UPPER(wanted)`.
///
/// The engine's catalog matches names ignoring case and keeps one spelling of names that differ only by case, so a
/// write could otherwise reach a different object than the one the statement named.
fn unique_spelling(
    kind: &str,
    wanted: &str,
    candidates: &[String],
    show: impl Fn(&str) -> String,
) -> std::result::Result<(), String> {
    match candidates {
        [only] if only == wanted => Ok(()),
        [] | [_] => Err(format!("HANA {kind} {} does not exist", show(wanted))),
        _ => {
            let mut names: Vec<String> = candidates.iter().map(|name| show(name)).collect();
            names.sort();
            Err(format!(
                "Cannot modify HANA {kind} {}: {} differ only by case, so the name is ambiguous and writes are refused",
                show(wanted),
                names.join(" and ")
            ))
        }
    }
}

fn text_column(row: &hdbconnect::Row, column: usize) -> std::result::Result<String, Box<dyn Error>> {
    Ok(row[column].clone().try_into::<String>()?)
}

/// Refuses a write unless `schema` and `table` are the only spellings of their names on the remote and `table` is a
/// table, not a view.
fn check_write_target(
    connection: &HanaConnection,
    schema: &str,
    table: &str,
) -> std::result::Result<(), Box<dyn Error>> {
    let lookup_failed = |e: hdbconnect::HdbError| HanaError::new(&format!("HANA catalog lookup failed: {e}"));
    let mut schemas = Vec::new();
    for row in connection.query(schema_candidates_query(schema)).map_err(lookup_failed)? {
        schemas.push(text_column(&row.map_err(lookup_failed)?, 0)?);
    }
    unique_spelling("schema", schema, &schemas, quote_identifier).map_err(|reason| HanaError::new(&reason))?;

    let mut objects = Vec::new();
    let mut kinds = Vec::new();
    for row in connection.query(object_candidates_query(schema, table)).map_err(lookup_failed)? {
        let row = row.map_err(lookup_failed)?;
        objects.push(text_column(&row, 0)?);
        kinds.push(text_column(&row, 1)?);
    }
    unique_spelling("table", table, &objects, |name| table_name(schema, name))
        .map_err(|reason| HanaError::new(&reason))?;
    if kinds[0] == "VIEW" {
        return Err(HanaError::new(&format!(
            "Cannot modify HANA view {}: INSERT and DELETE are supported on tables only",
            table_name(schema, table)
        )));
    }
    Ok(())
}

/// The engine types a HANA table's columns surface as (see `map_hana_type` and `output_type` in the scan); HANA
/// date and time columns surface as VARCHAR.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ColumnKind {
    Boolean,
    SmallInt,
    Integer,
    BigInt,
    Float,
    Double,
    Varchar,
    Blob,
}

impl ColumnKind {
    fn from_type_id(type_id: LogicalTypeId) -> Option<Self> {
        Some(match type_id {
            LogicalTypeId::Boolean => Self::Boolean,
            LogicalTypeId::SmallInt => Self::SmallInt,
            LogicalTypeId::Integer => Self::Integer,
            LogicalTypeId::BigInt => Self::BigInt,
            LogicalTypeId::Float => Self::Float,
            LogicalTypeId::Double => Self::Double,
            LogicalTypeId::Varchar => Self::Varchar,
            LogicalTypeId::Blob => Self::Blob,
            _ => return None,
        })
    }
}

/// Adapts a value to the type HANA declared for its parameter, which hdbconnect requires to match exactly.
///
/// A DOUBLE (how HANA DECIMAL columns surface) is sent to a DECIMAL parameter as its shortest round-trip decimal
/// string, which HANA parses. NaN and infinities are rejected for every column type: HANA's numeric types do not
/// hold them, and hdbconnect would send their raw bits.
fn fit_to_parameter(value: HdbValue<'static>, target: TypeId) -> std::result::Result<HdbValue<'static>, String> {
    let non_finite = match value {
        HdbValue::DOUBLE(d) if !d.is_finite() => Some(d.to_string()),
        HdbValue::REAL(f) if !f.is_finite() => Some(f.to_string()),
        _ => None,
    };
    if let Some(shown) = non_finite {
        return Err(format!("{shown} cannot be stored in a HANA {target} column"));
    }
    match (value, target) {
        (HdbValue::DOUBLE(d), TypeId::DECIMAL | TypeId::FIXED8 | TypeId::FIXED12 | TypeId::FIXED16) => {
            Ok(HdbValue::STRING(d.to_string()))
        }
        (value, target) => Ok(coerce_to_target(value, target)),
    }
}

/// One INSERT statement on its own HANA connection, with auto-commit off.
///
/// Dropping it without [`HanaInsert::commit`] rolls the statement back. It does not check that the catalog was attached
/// `WRITABLE`; that is the caller's job.
///
/// hdbconnect 0.31 reconnects and resends an `ExecuteDirect` or `Prepare` request on a new session after an I/O error,
/// but only while auto-commit is off (`AmConnCore::full_send_sync`). A resent COMMIT would then succeed on a session
/// without the inserted rows, so auto-commit is on whenever this sends one of those requests: for the prepare and for
/// the commit. The batches (`Execute`) are never resent.
#[doc(hidden)]
pub struct HanaInsert {
    target: String,
    columns: Vec<String>,
    target_types: Vec<TypeId>,
    session: u32,
    statement: PreparedStatement,
    connection: HanaConnection,
    committed: bool,
}

impl HanaInsert {
    /// Connects, checks the target with [`check_write_target`] and prepares
    /// `INSERT INTO "schema"."table" ("c1", …) VALUES (?, …)`.
    pub fn begin(
        url: &str,
        schema: &str,
        table: &str,
        columns: &[String],
    ) -> std::result::Result<Self, Box<dyn Error>> {
        let target = table_name(schema, table);
        let connection = safe_hana_connect(url.to_owned())?;
        connection.set_auto_commit(true)?;
        check_write_target(&connection, schema, table)?;
        let statement = connection
            .prepare(insert_sql(schema, table, columns))
            .map_err(|e| HanaError::new(&format!("HANA INSERT into {target} could not be prepared: {e}")))?;
        connection.set_auto_commit(false)?;
        let session = connection.id()?;
        let target_types: Vec<TypeId> = statement
            .parameter_descriptors()
            .iter_in()
            .map(|descriptor| descriptor.type_id())
            .collect();
        if target_types.len() != columns.len() {
            return Err(HanaError::new(&format!(
                "HANA INSERT into {target} expects {} values per row, the table has {} columns",
                target_types.len(),
                columns.len()
            )));
        }
        Ok(Self {
            target,
            columns: columns.to_vec(),
            target_types,
            session,
            statement,
            connection,
            committed: false,
        })
    }

    /// Sends `rows` (values in column order) as one batch, uncommitted.
    pub fn append_rows(&mut self, rows: Vec<Vec<HdbValue<'static>>>) -> std::result::Result<(), Box<dyn Error>> {
        if rows.is_empty() {
            return Ok(());
        }
        for row in rows {
            if row.len() != self.columns.len() {
                return Err(HanaError::new(&format!(
                    "HANA INSERT into {} received a row of {} values for {} columns",
                    self.target,
                    row.len(),
                    self.columns.len()
                )));
            }
            let mut fitted = Vec::with_capacity(row.len());
            for ((value, &target), column) in row.into_iter().zip(&self.target_types).zip(&self.columns) {
                fitted.push(fit_to_parameter(value, target).map_err(|reason| {
                    HanaError::new(&format!(
                        "HANA INSERT into {} failed for column {}: {reason}",
                        self.target,
                        quote_identifier(column)
                    ))
                })?);
            }
            self.statement
                .add_row_to_batch(fitted)
                .map_err(|e| HanaError::new(&format!("HANA INSERT into {} failed: {e}", self.target)))?;
        }
        self.statement
            .execute_batch()
            .map_err(|e| HanaError::new(&format!("HANA INSERT into {} failed: {e}", self.target)))?;
        Ok(())
    }

    /// Commits every row sent so far, or fails without having committed them on another session.
    pub fn commit(mut self) -> std::result::Result<(), Box<dyn Error>> {
        let failed = |reason: String| HanaError::new(&format!("HANA INSERT into {} failed: {reason}", self.target));
        self.connection.set_auto_commit(true)?;
        self.connection
            .commit()
            .map_err(|e| failed(format!("the commit was not confirmed: {e}")))?;
        if self.connection.id()? != self.session {
            return Err(failed(
                "the connection was replaced before the commit, so the rows were not written".to_owned(),
            ));
        }
        self.committed = true;
        Ok(())
    }
}

impl Drop for HanaInsert {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        // The engine drops the sink from an `extern "C"` callback, where a panic would abort. HANA also rolls back
        // the open transaction when the session ends, so a failed rollback here loses nothing.
        let connection = &self.connection;
        let _ = panic::catch_unwind(AssertUnwindSafe(|| connection.rollback()));
    }
}

/// Deletes the rows of `"schema"."table"` matching `predicate` (all rows when empty) and commits, after checking the
/// target with [`check_write_target`].
///
/// Auto-commit is on, so hdbconnect never resends the DELETE on a new session. It does not check that the catalog was
/// attached `WRITABLE`; that is the caller's job.
#[doc(hidden)]
pub fn delete_rows(url: &str, schema: &str, table: &str, predicate: &str) -> std::result::Result<u64, Box<dyn Error>> {
    let connection = safe_hana_connect(url.to_owned())?;
    connection.set_auto_commit(true)?;
    check_write_target(&connection, schema, table)?;
    let deleted = connection
        .dml(delete_sql(schema, table, predicate))
        .map_err(|e| HanaError::new(&format!("HANA DELETE from {} failed: {e}", table_name(schema, table))))?;
    Ok(deleted as u64)
}

struct HanaInsertSink {
    insert: HanaInsert,
    kinds: Vec<ColumnKind>,
}

impl HanaInsertSink {
    fn rows(&self, chunk: &DataChunkRef<'_>) -> Result<Vec<Vec<HdbValue<'static>>>> {
        let row_count = chunk.row_count()?;
        let mut rows: Vec<Vec<HdbValue<'static>>> =
            (0..row_count).map(|_| Vec::with_capacity(self.kinds.len())).collect();
        for (col, kind) in self.kinds.iter().enumerate() {
            macro_rules! column {
                ($t:ty, $convert:expr) => {{
                    let reader = chunk.get_vector_at::<$t>(col)?.reader()?;
                    for (row, values) in rows.iter_mut().enumerate() {
                        values.push(reader.get(row)?.map_or(HdbValue::NULL, $convert));
                    }
                }};
            }
            match kind {
                ColumnKind::Boolean => column!(bool, |v: &bool| HdbValue::BOOLEAN(*v)),
                ColumnKind::SmallInt => column!(i16, |v: &i16| HdbValue::SMALLINT(*v)),
                ColumnKind::Integer => column!(i32, |v: &i32| HdbValue::INT(*v)),
                ColumnKind::BigInt => column!(i64, |v: &i64| HdbValue::BIGINT(*v)),
                ColumnKind::Float => column!(f32, |v: &f32| HdbValue::REAL(*v)),
                ColumnKind::Double => column!(f64, |v: &f64| HdbValue::DOUBLE(*v)),
                ColumnKind::Varchar => column!(String, |v: &str| HdbValue::STRING(v.to_owned())),
                ColumnKind::Blob => column!(BlobValue, |v: &[u8]| HdbValue::BINARY(v.to_vec())),
            }
        }
        Ok(rows)
    }
}

impl InsertSink for HanaInsertSink {
    fn append(&mut self, _context: &Context, chunk: &DataChunkRef<'_>) -> Result<()> {
        let rows = self.rows(chunk)?;
        self.insert.append_rows(rows).map_err(exec_error)
    }

    fn finish(self: Box<Self>, _context: &Context) -> Result<()> {
        self.insert.commit().map_err(exec_error)
    }
}

pub(crate) fn begin_insert(url: &str, info: &InsertInfo<'_>) -> Result<Box<dyn InsertSink>> {
    let schema = info.schema()?;
    let table = info.table()?;
    let mut names = Vec::new();
    let mut kinds = Vec::new();
    for (name, logical_type) in info.columns()? {
        let kind = ColumnKind::from_type_id(logical_type.id()?).ok_or_else(|| {
            let type_name = logical_type.to_text().unwrap_or_else(|_| "unknown".to_owned());
            NeoError::invalid_input(format!(
                "Cannot INSERT into HANA table {}: column {} has unsupported type {type_name}",
                table_name(schema, table),
                quote_identifier(&name)
            ))
        })?;
        names.push(name);
        kinds.push(kind);
    }
    let insert = HanaInsert::begin(url, schema, table, &names).map_err(exec_error)?;
    Ok(Box::new(HanaInsertSink { insert, kinds }))
}

pub(crate) fn delete(url: &str, info: &DeleteInfo<'_>) -> Result<u64> {
    delete_rows(url, info.schema()?, info.table()?, info.predicate()?).map_err(exec_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insert_sql_quotes_identifiers() {
        assert_eq!(
            insert_sql("My\"S", "T", &["a".into(), "b c".into()]),
            r#"INSERT INTO "My""S"."T" ("a", "b c") VALUES (?, ?)"#
        );
    }

    #[test]
    fn delete_sql_with_and_without_predicate() {
        assert_eq!(delete_sql("S", "T", ""), r#"DELETE FROM "S"."T""#);
        assert_eq!(
            delete_sql("S", "T", "(\"a\" = 1)"),
            r#"DELETE FROM "S"."T" WHERE ("a" = 1)"#
        );
    }

    #[test]
    fn candidate_queries_quote_names_as_literals() {
        assert_eq!(
            schema_candidates_query("O'S"),
            "SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE UPPER(SCHEMA_NAME) = UPPER('O''S')"
        );
        assert_eq!(
            object_candidates_query("S", "it's"),
            "SELECT TABLE_NAME, 'TABLE' FROM SYS.TABLES WHERE SCHEMA_NAME = 'S' AND UPPER(TABLE_NAME) = UPPER('it''s') \
             UNION ALL SELECT VIEW_NAME, 'VIEW' FROM SYS.VIEWS WHERE SCHEMA_NAME = 'S' AND UPPER(VIEW_NAME) = UPPER('it''s')"
        );
    }

    #[test]
    fn single_exact_spelling_is_accepted() {
        let show = |name: &str| table_name("S", name);
        assert!(unique_spelling("table", "COHORT", &["COHORT".to_owned()], show).is_ok());
    }

    #[test]
    fn spellings_differing_by_case_are_refused() {
        let show = |name: &str| table_name("S", name);
        let candidates = ["cohort_x".to_owned(), "COHORT_X".to_owned()];
        let expected = r#"Cannot modify HANA table "S"."COHORT_X": "S"."COHORT_X" and "S"."cohort_x" differ only by case, so the name is ambiguous and writes are refused"#;
        assert_eq!(unique_spelling("table", "COHORT_X", &candidates, show).unwrap_err(), expected);
        assert_eq!(
            unique_spelling("schema", "cdm", &["CDM".to_owned(), "cdm".to_owned()], quote_identifier).unwrap_err(),
            r#"Cannot modify HANA schema "cdm": "CDM" and "cdm" differ only by case, so the name is ambiguous and writes are refused"#
        );
    }

    #[test]
    fn missing_or_differently_spelled_name_does_not_exist() {
        let show = |name: &str| table_name("S", name);
        assert_eq!(
            unique_spelling("table", "COHORT", &[], show).unwrap_err(),
            r#"HANA table "S"."COHORT" does not exist"#
        );
        assert_eq!(
            unique_spelling("table", "COHORT", &["cohort".to_owned()], show).unwrap_err(),
            r#"HANA table "S"."COHORT" does not exist"#
        );
    }

    #[test]
    fn column_kinds_cover_the_scanned_types_only() {
        assert_eq!(
            ColumnKind::from_type_id(LogicalTypeId::Boolean),
            Some(ColumnKind::Boolean)
        );
        assert_eq!(
            ColumnKind::from_type_id(LogicalTypeId::SmallInt),
            Some(ColumnKind::SmallInt)
        );
        assert_eq!(
            ColumnKind::from_type_id(LogicalTypeId::Integer),
            Some(ColumnKind::Integer)
        );
        assert_eq!(
            ColumnKind::from_type_id(LogicalTypeId::BigInt),
            Some(ColumnKind::BigInt)
        );
        assert_eq!(ColumnKind::from_type_id(LogicalTypeId::Float), Some(ColumnKind::Float));
        assert_eq!(
            ColumnKind::from_type_id(LogicalTypeId::Double),
            Some(ColumnKind::Double)
        );
        assert_eq!(
            ColumnKind::from_type_id(LogicalTypeId::Varchar),
            Some(ColumnKind::Varchar)
        );
        assert_eq!(ColumnKind::from_type_id(LogicalTypeId::Blob), Some(ColumnKind::Blob));
        assert_eq!(ColumnKind::from_type_id(LogicalTypeId::Timestamp), None);
        assert_eq!(ColumnKind::from_type_id(LogicalTypeId::Date), None);
        assert_eq!(ColumnKind::from_type_id(LogicalTypeId::Decimal), None);
        assert_eq!(ColumnKind::from_type_id(LogicalTypeId::TinyInt), None);
    }

    #[test]
    fn values_fit_their_parameter_types() {
        assert!(matches!(
            fit_to_parameter(HdbValue::NULL, TypeId::INT),
            Ok(HdbValue::NULL)
        ));
        assert!(matches!(
            fit_to_parameter(HdbValue::SMALLINT(7), TypeId::TINYINT),
            Ok(HdbValue::TINYINT(7))
        ));
        assert!(matches!(
            fit_to_parameter(HdbValue::INT(7), TypeId::INT),
            Ok(HdbValue::INT(7))
        ));
        assert!(matches!(
            fit_to_parameter(HdbValue::BIGINT(7), TypeId::BIGINT),
            Ok(HdbValue::BIGINT(7))
        ));
        assert!(matches!(
            fit_to_parameter(HdbValue::BOOLEAN(true), TypeId::BOOLEAN),
            Ok(HdbValue::BOOLEAN(true))
        ));
        assert!(matches!(
            fit_to_parameter(HdbValue::REAL(1.5), TypeId::REAL),
            Ok(HdbValue::REAL(_))
        ));
        assert!(matches!(
            fit_to_parameter(HdbValue::DOUBLE(1.5), TypeId::DOUBLE),
            Ok(HdbValue::DOUBLE(_))
        ));
        assert!(
            matches!(fit_to_parameter(HdbValue::DOUBLE(12.5), TypeId::DECIMAL), Ok(HdbValue::STRING(ref s)) if s == "12.5")
        );
        assert!(fit_to_parameter(HdbValue::DOUBLE(f64::NAN), TypeId::DECIMAL).is_err());
        assert!(fit_to_parameter(HdbValue::DOUBLE(f64::INFINITY), TypeId::FIXED16).is_err());
        assert!(matches!(
            fit_to_parameter(HdbValue::STRING("2024-01-15 12:34:56.789".into()), TypeId::LONGDATE),
            Ok(HdbValue::STRING(_))
        ));
        assert!(matches!(
            fit_to_parameter(HdbValue::BINARY(vec![1]), TypeId::BLOB),
            Ok(HdbValue::BINARY(_))
        ));
    }

    #[test]
    fn non_finite_floats_are_rejected_for_every_column_type() {
        assert_eq!(
            fit_to_parameter(HdbValue::DOUBLE(f64::NAN), TypeId::DOUBLE).unwrap_err(),
            "NaN cannot be stored in a HANA DOUBLE column"
        );
        assert_eq!(
            fit_to_parameter(HdbValue::DOUBLE(f64::NEG_INFINITY), TypeId::DECIMAL).unwrap_err(),
            "-inf cannot be stored in a HANA DECIMAL column"
        );
        assert_eq!(
            fit_to_parameter(HdbValue::REAL(f32::INFINITY), TypeId::REAL).unwrap_err(),
            "inf cannot be stored in a HANA REAL column"
        );
        assert!(fit_to_parameter(HdbValue::REAL(f32::NAN), TypeId::REAL).is_err());
    }

    #[test]
    fn out_of_range_tinyint_is_left_to_hana() {
        assert!(matches!(
            fit_to_parameter(HdbValue::SMALLINT(-1), TypeId::TINYINT),
            Ok(HdbValue::STRING(ref s)) if s == "-1"
        ));
    }
}
