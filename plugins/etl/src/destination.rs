use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use etl_lib::destination::Destination;
use etl_lib::error::EtlResult;
use etl_lib::types::{Cell, Event, PgLsn, TableId, TableRow};
use etl_postgres::types::{ColumnSchema, TableSchema};

use crate::pipeline_registry;
use crate::sql::{catalog_lock, extract_i64_scalar, quote_ident, Session};
use crate::state::{Position, StateDb, TableState};
use crate::type_mapping::{cell_to_sql_literal, pg_type_to_duckdb};

/// trexsql destination for the Supabase ETL pipeline.
///
/// Implements the ETL `Destination` trait, writing CDC events and table rows
/// into the local trexsql database via the shared trex_pool write queue.
pub struct DuckDbDestination {
    pipeline_name: String,
    /// Schemas read from the source catalog when a table was synchronised.
    schemas: Arc<Mutex<HashMap<TableId, TableSchema>>>,
    progress: Option<Progress>,
    stream: Mutex<Stream>,
}

/// Stored positions, shared by all workers of a pipeline.
#[derive(Clone)]
struct Progress {
    db: StateDb,
    applied: Arc<Mutex<HashMap<TableId, Position>>>,
}

/// What one replication connection has sent so far.
#[derive(Default)]
struct Stream {
    relations: HashMap<TableId, TableSchema>,
    positions: HashMap<TableId, Position>,
}

/// etl-lib clones the destination for every worker attempt, and every attempt
/// opens a new replication connection, so a clone starts with an empty stream.
impl Clone for DuckDbDestination {
    fn clone(&self) -> Self {
        Self {
            pipeline_name: self.pipeline_name.clone(),
            schemas: self.schemas.clone(),
            progress: self.progress.clone(),
            stream: Mutex::default(),
        }
    }
}

enum Statement {
    /// Adds exactly one row.
    Insert(String),
    /// Reports the number of rows it changed.
    Change(String),
}

impl DuckDbDestination {
    pub fn new(
        pipeline_name: String,
        schemas: Arc<Mutex<HashMap<TableId, TableSchema>>>,
    ) -> Self {
        Self {
            pipeline_name,
            schemas,
            progress: None,
            stream: Mutex::default(),
        }
    }

    /// A destination that commits its position with the rows it writes and skips
    /// changes that `tables` already contains.
    pub fn with_state(
        pipeline_name: String,
        schemas: Arc<Mutex<HashMap<TableId, TableSchema>>>,
        db: StateDb,
        tables: &std::collections::BTreeMap<TableId, TableState>,
    ) -> Self {
        let applied = tables.iter().map(|(id, t)| (*id, t.applied)).collect();
        Self {
            progress: Some(Progress {
                db,
                applied: Arc::new(Mutex::new(applied)),
            }),
            ..Self::new(pipeline_name, schemas)
        }
    }

    fn execute_sql(&self, sql: &str) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        Session::open()?.execute(sql)?;
        Ok(())
    }

    /// Runs the statements and stores the new positions in one transaction.
    /// Returns the number of rows changed.
    fn apply(
        &self,
        statements: &[Statement],
        positions: &HashMap<TableId, Position>,
    ) -> Result<u64, String> {
        fn flush(session: &Session, inserts: &mut Vec<&str>) -> Result<u64, String> {
            let rows = inserts.len() as u64;
            if rows > 0 {
                session.execute(&inserts.join(";\n"))?;
                inserts.clear();
            }
            Ok(rows)
        }

        Session::open()?.transaction(|session| {
            let mut rows = 0;
            let mut inserts = Vec::new();
            for statement in statements {
                match statement {
                    Statement::Insert(sql) => inserts.push(sql.as_str()),
                    Statement::Change(sql) => {
                        rows += flush(session, &mut inserts)?;
                        let result = session.execute(sql)?;
                        rows += extract_i64_scalar(&result).unwrap_or(0) as u64;
                    }
                }
            }
            rows += flush(session, &mut inserts)?;
            if let Some(progress) = &self.progress {
                for (id, position) in positions {
                    progress.db.save_position(session, *id, *position)?;
                }
            }
            Ok(rows)
        })
    }

    /// The schema to decode a table's changes with, given a relation message.
    ///
    /// With REPLICA IDENTITY FULL every column is flagged as part of the key, so
    /// the primary key has to come from the catalog schema. Otherwise the flags
    /// name the columns that old rows contain, which need not be the primary key.
    fn relation_schema(catalog: Option<&TableSchema>, relation: &TableSchema) -> TableSchema {
        let mut schema = relation.clone();
        let Some(catalog) = catalog else {
            return schema;
        };
        let identity_full = relation.column_schemas.iter().all(|c| c.primary);
        for column in &mut schema.column_schemas {
            let known = catalog.column_schemas.iter().find(|c| c.name == column.name);
            column.nullable = known.map_or(true, |c| c.nullable);
            if identity_full {
                column.primary = known.is_some_and(|c| c.primary);
            }
        }
        schema
    }

    pub(crate) fn build_ensure_schema_sql(schema_name: &str) -> String {
        format!(
            "CREATE SCHEMA IF NOT EXISTS \"{}\"",
            schema_name.replace('"', "\"\"")
        )
    }

    fn ensure_schema(&self, schema_name: &str) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        self.execute_sql(&Self::build_ensure_schema_sql(schema_name))
    }

    fn column_type(col: &ColumnSchema) -> String {
        // PostgreSQL numeric typmod packs precision and signed 11-bit scale
        // after a four-byte varlena header. Keep out-of-range values as text.
        if col.typ == etl_lib::types::Type::NUMERIC && col.modifier >= 4 {
            let modifier = col.modifier - 4;
            let precision = modifier >> 16;
            let scale = modifier & 0x7ff;
            if (1..=38).contains(&precision) && scale <= precision {
                return format!("DECIMAL({precision},{scale})");
            }
        }
        pg_type_to_duckdb(&col.typ).to_owned()
    }

    fn destination_error(detail: String) -> etl_lib::error::EtlError {
        etl_lib::error::EtlError::from((
            etl_lib::error::ErrorKind::DestinationQueryFailed,
            "cannot apply replication event",
            detail,
        ))
    }

    fn batch_schema<'a>(
        &self,
        batch: &'a mut HashMap<TableId, TableSchema>,
        id: TableId,
    ) -> EtlResult<&'a TableSchema> {
        use std::collections::hash_map::Entry;
        Ok(match batch.entry(id) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let cache = self
                    .schemas
                    .lock()
                    .map_err(|e| Self::destination_error(e.to_string()))?;
                let schema = cache
                    .get(&id)
                    .ok_or_else(|| Self::destination_error(format!("missing schema for {id:?}")))?;
                entry.insert(schema.clone())
            }
        })
    }

    pub(crate) fn build_drop_table_sql(table_schema: &TableSchema) -> String {
        format!(
            "DROP TABLE IF EXISTS {}.{}",
            quote_ident(&table_schema.name.schema),
            quote_ident(&table_schema.name.name)
        )
    }

    /// `"column" = value`, or `IS NULL`, which `= NULL` would never match.
    fn match_clause(column: &ColumnSchema, value: &Cell) -> String {
        match value {
            Cell::Null => format!("{} IS NULL", quote_ident(&column.name)),
            value => format!("{} = {}", quote_ident(&column.name), cell_to_sql_literal(value)),
        }
    }

    pub(crate) fn build_ensure_table_sql(table_schema: &TableSchema) -> String {
        let schema_name = &table_schema.name.schema;
        let table_name = &table_schema.name.name;

        let columns: Vec<String> = table_schema
            .column_schemas
            .iter()
            .map(|col| {
                let duckdb_type = Self::column_type(col);
                format!(
                    "\"{}\" {}",
                    col.name.replace('"', "\"\""),
                    duckdb_type
                )
            })
            .collect();

        format!(
            "CREATE TABLE IF NOT EXISTS \"{}\".\"{}\" ({})",
            schema_name.replace('"', "\"\""),
            table_name.replace('"', "\"\""),
            columns.join(", ")
        )
    }

    fn ensure_table(
        &self,
        table_schema: &TableSchema,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let _guard = catalog_lock();
        self.ensure_schema(&table_schema.name.schema)?;
        self.execute_sql(&Self::build_ensure_table_sql(table_schema))
    }

    fn build_schema_evolution_sqls(table_schema: &TableSchema) -> Vec<String> {
        let schema_name = &table_schema.name.schema;
        let table_name = &table_schema.name.name;

        table_schema
            .column_schemas
            .iter()
            .map(|col| {
                let duckdb_type = Self::column_type(col);
                format!(
                    "ALTER TABLE \"{}\".\"{}\" ADD COLUMN IF NOT EXISTS \"{}\" {}",
                    schema_name.replace('"', "\"\""),
                    table_name.replace('"', "\"\""),
                    col.name.replace('"', "\"\""),
                    duckdb_type
                )
            })
            .collect()
    }

    fn handle_schema_evolution(
        &self,
        table_schema: &TableSchema,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        for sql in Self::build_schema_evolution_sqls(table_schema) {
            self.execute_sql(&sql)?;
        }
        Ok(())
    }

    fn build_insert_sql(
        &self,
        schema: &str,
        table: &str,
        columns: &[ColumnSchema],
        row: &TableRow,
    ) -> String {
        let col_names: Vec<String> = columns
            .iter()
            .map(|c| format!("\"{}\"", c.name.replace('"', "\"\"")))
            .collect();

        let values: Vec<String> = row.values.iter().map(|c| cell_to_sql_literal(c)).collect();

        format!(
            "INSERT INTO \"{}\".\"{}\" ({}) VALUES ({})",
            schema.replace('"', "\"\""),
            table.replace('"', "\"\""),
            col_names.join(", "),
            values.join(", ")
        )
    }

    fn build_update_sql(
        &self,
        schema: &str,
        table: &str,
        columns: &[ColumnSchema],
        row: &TableRow,
        old: Option<&TableRow>,
        is_unsent: impl Fn(usize) -> bool,
    ) -> Option<String> {
        let pk_cols: Vec<(usize, &ColumnSchema)> = columns
            .iter()
            .enumerate()
            .filter(|(_, c)| c.primary)
            .collect();

        if pk_cols.is_empty() || row.values.len() != columns.len() {
            return None;
        }

        // Without another value to write the key is set to itself.
        let only_key = columns
            .iter()
            .enumerate()
            .all(|(i, c)| c.primary || is_unsent(i));
        let set_clauses: Vec<String> = columns
            .iter()
            .enumerate()
            .filter(|(i, c)| {
                if c.primary {
                    old.is_some() || only_key
                } else {
                    !is_unsent(*i)
                }
            })
            .map(|(i, c)| {
                format!("{} = {}", quote_ident(&c.name), cell_to_sql_literal(&row.values[i]))
            })
            .collect();

        let where_clauses: Vec<String> = pk_cols
            .iter()
            .filter_map(|(i, c)| {
                // etl-lib moves an old value that did not change into the new row.
                old.and_then(|o| o.values.get(*i))
                    .filter(|v| **v != Cell::Null)
                    .or(row.values.get(*i))
                    .map(|v| Self::match_clause(c, v))
            })
            .collect();

        if where_clauses.len() != pk_cols.len() {
            return None;
        }
        Some(format!(
            "UPDATE \"{}\".\"{}\" SET {} WHERE {}",
            schema.replace('"', "\"\""),
            table.replace('"', "\"\""),
            set_clauses.join(", "),
            where_clauses.join(" AND ")
        ))
    }

    fn build_delete_sql(
        &self,
        schema: &str,
        table: &str,
        columns: &[ColumnSchema],
        row: &TableRow,
    ) -> Option<String> {
        let pk_cols: Vec<(usize, &ColumnSchema)> = columns
            .iter()
            .enumerate()
            .filter(|(_, c)| c.primary)
            .collect();

        if pk_cols.is_empty() {
            return None;
        }

        let where_clauses: Vec<String> = pk_cols
            .iter()
            .filter_map(|(i, c)| row.values.get(*i).map(|v| Self::match_clause(c, v)))
            .collect();

        if where_clauses.len() != pk_cols.len() {
            return None;
        }
        Some(format!(
            "DELETE FROM \"{}\".\"{}\" WHERE {}",
            schema.replace('"', "\"\""),
            table.replace('"', "\"\""),
            where_clauses.join(" AND ")
        ))
    }
}

impl Destination for DuckDbDestination {
    fn name() -> &'static str {
        "duckdb"
    }

    async fn truncate_table(&self, _table_id: TableId) -> EtlResult<()> {
        // Called before a copy starts. The store recreates a target it may replace
        // and `cdc_only` must keep the existing rows, so there is nothing to do.
        Ok(())
    }

    async fn write_table_rows(
        &self,
        table_id: TableId,
        table_rows: Vec<TableRow>,
    ) -> EtlResult<()> {
        if table_rows.is_empty() {
            return Ok(());
        }

        let schema = self
            .schemas
            .lock()
            .map_err(|e| {
                etl_lib::error::EtlError::from((
                    etl_lib::error::ErrorKind::DestinationError,
                    "schema lock failed",
                    e.to_string(),
                ))
            })?
            .get(&table_id)
            .cloned()
            .ok_or_else(|| {
                etl_lib::error::EtlError::from((
                    etl_lib::error::ErrorKind::DestinationError,
                    "no schema for table during snapshot copy",
                ))
            })?;

        self.ensure_table(&schema).map_err(|e| {
            etl_lib::error::EtlError::from((
                etl_lib::error::ErrorKind::DestinationQueryFailed,
                "ensure_table failed during snapshot copy",
                e.to_string(),
            ))
        })?;

        let mut sql_batch = Vec::new();
        for row in &table_rows {
            sql_batch.push(self.build_insert_sql(
                &schema.name.schema,
                &schema.name.name,
                &schema.column_schemas,
                row,
            ));
        }

        if !sql_batch.is_empty() {
            let combined = sql_batch.join(";\n") + ";";
            self.execute_sql(&combined).map_err(|e| {
                etl_lib::error::EtlError::from((
                    etl_lib::error::ErrorKind::DestinationQueryFailed,
                    "batch SQL execution failed during snapshot copy",
                    e.to_string(),
                ))
            })?;
        }

        let row_count = table_rows.len() as u64;
        pipeline_registry::registry().update_stats(&self.pipeline_name, row_count);

        Ok(())
    }

    async fn write_events(&self, events: Vec<Event>) -> EtlResult<()> {
        pipeline_registry::registry().transition_to_streaming_once(&self.pipeline_name);

        let applied = match &self.progress {
            Some(progress) => progress
                .applied
                .lock()
                .map_err(|e| Self::destination_error(e.to_string()))?
                .clone(),
            None => HashMap::new(),
        };
        let mut stream = self
            .stream
            .lock()
            .map_err(|e| Self::destination_error(e.to_string()))?;
        let Stream { relations, positions } = &mut *stream;
        let mut new_positions: HashMap<TableId, Position> = HashMap::new();
        // Advances the table's position; false if the change was applied before.
        let mut advance = |id: TableId, commit_lsn: PgLsn, start_lsn: PgLsn| {
            let position = positions.entry(id).or_default();
            *position = position.next(commit_lsn, start_lsn);
            let is_new = applied.get(&id).map_or(true, |a| *position > *a);
            if is_new {
                new_positions.insert(id, *position);
            }
            is_new
        };

        let mut statements = Vec::new();
        for event in &events {
            match event {
                Event::Relation(rel) => {
                    let ts = {
                        let catalog = self
                            .schemas
                            .lock()
                            .map_err(|e| Self::destination_error(e.to_string()))?;
                        Self::relation_schema(catalog.get(&rel.table_schema.id), &rel.table_schema)
                    };
                    self.ensure_table(&ts)
                        .and_then(|_| self.handle_schema_evolution(&ts))
                        .map_err(|e| Self::destination_error(e.to_string()))?;
                    relations.insert(ts.id, ts);
                }
                Event::Insert(ins) => {
                    if !advance(ins.table_id, ins.commit_lsn, ins.start_lsn) {
                        continue;
                    }
                    let ts = self.batch_schema(relations, ins.table_id)?;
                    statements.push(Statement::Insert(self.build_insert_sql(
                        &ts.name.schema,
                        &ts.name.name,
                        &ts.column_schemas,
                        &ins.table_row,
                    )));
                }
                Event::Update(upd) => {
                    if !advance(upd.table_id, upd.commit_lsn, upd.start_lsn) {
                        continue;
                    }
                    let ts = self.batch_schema(relations, upd.table_id)?;
                    let old = upd.old_table_row.as_ref();
                    // See `unsent_columns` in vendor/postgres-replication: next to a key
                    // tuple, NULL marks a value that the source did not send.
                    let is_unsent = |i: usize| {
                        old.is_some_and(|(is_key, row)| {
                            *is_key && row.values.get(i) == Some(&Cell::Null)
                        })
                    };
                    statements.push(Statement::Change(
                        self.build_update_sql(
                            &ts.name.schema,
                            &ts.name.name,
                            &ts.column_schemas,
                            &upd.table_row,
                            old.map(|(_, row)| row),
                            is_unsent,
                        )
                        .ok_or_else(|| Self::destination_error("missing update identity".into()))?,
                    ));
                }
                Event::Delete(del) => {
                    if !advance(del.table_id, del.commit_lsn, del.start_lsn) {
                        continue;
                    }
                    let ts = self.batch_schema(relations, del.table_id)?;
                    let stmt = del.old_table_row.as_ref().and_then(|(_, row)| {
                        self.build_delete_sql(&ts.name.schema, &ts.name.name, &ts.column_schemas, row)
                    });
                    statements.push(Statement::Change(
                        stmt.ok_or_else(|| Self::destination_error("missing delete identity".into()))?,
                    ));
                }
                Event::Truncate(trunc) => {
                    for rel_id in &trunc.rel_ids {
                        let id = TableId::new(*rel_id);
                        if !advance(id, trunc.commit_lsn, trunc.start_lsn) {
                            continue;
                        }
                        let ts = self.batch_schema(relations, id)?;
                        statements.push(Statement::Change(format!(
                            "DELETE FROM {}.{}",
                            quote_ident(&ts.name.schema),
                            quote_ident(&ts.name.name)
                        )));
                    }
                }
                Event::Begin(_) | Event::Commit(_) | Event::Unsupported => {}
            }
        }

        if statements.is_empty() {
            return Ok(());
        }
        let rows_changed = self.apply(&statements, &new_positions).map_err(|e| {
            etl_lib::error::EtlError::from((
                etl_lib::error::ErrorKind::DestinationQueryFailed,
                "batch SQL execution failed",
                e,
            ))
        })?;
        if let Some(progress) = &self.progress {
            progress
                .applied
                .lock()
                .map_err(|e| Self::destination_error(e.to_string()))?
                .extend(new_positions);
        }
        if rows_changed > 0 {
            pipeline_registry::registry().update_stats(&self.pipeline_name, rows_changed);
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use etl_lib::types::Type;
    use etl_postgres::types::{ColumnSchema, TableId, TableName, TableSchema};
    use std::sync::Arc;

    fn make_schema(cols: Vec<(&str, Type, bool)>) -> TableSchema {
        TableSchema {
            id: TableId::new(1),
            name: TableName {
                schema: "public".to_string(),
                name: "t".to_string(),
            },
            column_schemas: cols
                .into_iter()
                .map(|(n, ty, pk)| ColumnSchema {
                    name: n.to_string(),
                    typ: ty,
                    modifier: -1,
                    nullable: !pk,
                    primary: pk,
                })
                .collect(),
        }
    }

    fn dest() -> DuckDbDestination {
        DuckDbDestination::new(
            "p".to_string(),
            Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        )
    }

    // --- build_ensure_schema_sql ---

    #[test]
    fn build_ensure_schema_basic() {
        assert_eq!(
            DuckDbDestination::build_ensure_schema_sql("public"),
            "CREATE SCHEMA IF NOT EXISTS \"public\""
        );
    }

    #[test]
    fn build_ensure_schema_quotes_embedded_quote() {
        // a" should become a"" inside the quoted identifier.
        assert_eq!(
            DuckDbDestination::build_ensure_schema_sql("a\"b"),
            "CREATE SCHEMA IF NOT EXISTS \"a\"\"b\""
        );
    }

    // --- build_ensure_table_sql ---

    #[test]
    fn build_ensure_table_basic() {
        let s = make_schema(vec![
            ("id", Type::INT4, true),
            ("name", Type::VARCHAR, false),
        ]);
        let sql = DuckDbDestination::build_ensure_table_sql(&s);
        assert_eq!(
            sql,
            "CREATE TABLE IF NOT EXISTS \"public\".\"t\" (\"id\" INTEGER, \"name\" VARCHAR)"
        );
    }

    #[test]
    fn build_ensure_table_quotes_identifiers() {
        let mut s = make_schema(vec![("a\"b", Type::INT4, true)]);
        s.name.schema = "sch\"ema".to_string();
        s.name.name = "ta\"ble".to_string();
        let sql = DuckDbDestination::build_ensure_table_sql(&s);
        assert!(sql.contains("\"sch\"\"ema\".\"ta\"\"ble\""));
        assert!(sql.contains("\"a\"\"b\" INTEGER"));
    }

    #[test]
    fn build_ensure_table_no_columns() {
        let s = make_schema(vec![]);
        let sql = DuckDbDestination::build_ensure_table_sql(&s);
        assert_eq!(sql, "CREATE TABLE IF NOT EXISTS \"public\".\"t\" ()");
    }

    // --- build_schema_evolution_sqls ---

    #[test]
    fn build_schema_evolution_sqls_one_per_column() {
        let s = make_schema(vec![
            ("id", Type::INT4, true),
            ("name", Type::VARCHAR, false),
        ]);
        let sqls = DuckDbDestination::build_schema_evolution_sqls(&s);
        assert_eq!(sqls.len(), 2);
        assert_eq!(
            sqls[0],
            "ALTER TABLE \"public\".\"t\" ADD COLUMN IF NOT EXISTS \"id\" INTEGER"
        );
        assert_eq!(
            sqls[1],
            "ALTER TABLE \"public\".\"t\" ADD COLUMN IF NOT EXISTS \"name\" VARCHAR"
        );
    }

    #[test]
    fn build_schema_evolution_sqls_quotes_identifiers() {
        let mut s = make_schema(vec![("c\"x", Type::INT4, false)]);
        s.name.schema = "s\"ch".to_string();
        s.name.name = "t\"bl".to_string();
        let sqls = DuckDbDestination::build_schema_evolution_sqls(&s);
        assert_eq!(sqls.len(), 1);
        assert_eq!(
            sqls[0],
            "ALTER TABLE \"s\"\"ch\".\"t\"\"bl\" ADD COLUMN IF NOT EXISTS \"c\"\"x\" INTEGER"
        );
    }

    #[test]
    fn build_schema_evolution_sqls_empty() {
        let s = make_schema(vec![]);
        let sqls = DuckDbDestination::build_schema_evolution_sqls(&s);
        assert!(sqls.is_empty());
    }

    // --- build_insert_sql ---

    #[test]
    fn build_insert_sql_basic() {
        let d = dest();
        let s = make_schema(vec![("id", Type::INT4, true), ("name", Type::VARCHAR, false)]);
        let row = TableRow {
            values: vec![Cell::I32(7), Cell::String("alice".into())],
        };
        let sql = d.build_insert_sql("public", "t", &s.column_schemas, &row);
        assert_eq!(
            sql,
            "INSERT INTO \"public\".\"t\" (\"id\", \"name\") VALUES (7, 'alice')"
        );
    }

    #[test]
    fn build_insert_sql_quotes_identifiers_and_values() {
        let d = dest();
        let s = make_schema(vec![("c\"x", Type::VARCHAR, false)]);
        let row = TableRow {
            values: vec![Cell::String("a'b".into())],
        };
        let sql = d.build_insert_sql("sch\"x", "t\"x", &s.column_schemas, &row);
        assert!(sql.contains("\"sch\"\"x\".\"t\"\"x\""));
        assert!(sql.contains("\"c\"\"x\""));
        assert!(sql.contains("'a''b'"));
    }

    #[test]
    fn build_insert_sql_handles_nulls() {
        let d = dest();
        let s = make_schema(vec![("id", Type::INT4, true), ("name", Type::VARCHAR, false)]);
        let row = TableRow {
            values: vec![Cell::I32(1), Cell::Null],
        };
        let sql = d.build_insert_sql("public", "t", &s.column_schemas, &row);
        assert_eq!(
            sql,
            "INSERT INTO \"public\".\"t\" (\"id\", \"name\") VALUES (1, NULL)"
        );
    }

    // --- build_update_sql ---

    #[test]
    fn build_update_sql_basic() {
        let d = dest();
        let s = make_schema(vec![
            ("id", Type::INT4, true),
            ("name", Type::VARCHAR, false),
            ("active", Type::BOOL, false),
        ]);
        let row = TableRow {
            values: vec![Cell::I32(7), Cell::String("bob".into()), Cell::Bool(true)],
        };
        let sql = d
            .build_update_sql("public", "t", &s.column_schemas, &row, None, |_| false)
            .unwrap();
        assert_eq!(
            sql,
            "UPDATE \"public\".\"t\" SET \"name\" = 'bob', \"active\" = TRUE WHERE \"id\" = 7"
        );
    }

    #[test]
    fn build_update_sql_no_primary_key_returns_none() {
        let d = dest();
        let s = make_schema(vec![("a", Type::INT4, false), ("b", Type::INT4, false)]);
        let row = TableRow {
            values: vec![Cell::I32(1), Cell::I32(2)],
        };
        assert!(d
            .build_update_sql("public", "t", &s.column_schemas, &row, None, |_| false)
            .is_none());
    }

    #[test]
    fn key_only_update_uses_previous_identity() {
        let d = dest();
        let s = make_schema(vec![("a", Type::INT4, true), ("b", Type::INT4, true)]);
        let old = TableRow {
            values: vec![Cell::I32(1), Cell::I32(2)],
        };
        let new = TableRow {
            values: vec![Cell::I32(1), Cell::I32(3)],
        };
        let sql = d
            .build_update_sql("public", "t", &s.column_schemas, &new, Some(&old), |_| false)
            .unwrap();
        assert_eq!(
            sql,
            r#"UPDATE "public"."t" SET "a" = 1, "b" = 3 WHERE "a" = 1 AND "b" = 2"#
        );
    }

    #[test]
    fn schema_survives_batch_boundary_and_unknown_table_fails() {
        let d = dest();
        let s = make_schema(vec![("id", Type::INT4, true)]);
        let id = s.id;
        assert!(d.batch_schema(&mut HashMap::new(), id).is_err());
        d.schemas.lock().unwrap().insert(id, s);
        assert_eq!(d.batch_schema(&mut HashMap::new(), id).unwrap().id, id);
    }

    #[test]
    fn numeric_preserves_representable_scale() {
        let mut s = make_schema(vec![("n", Type::NUMERIC, false)]);
        let col = &mut s.column_schemas[0];
        for (modifier, expected) in [
            (-1, "VARCHAR"),
            ((18 << 16) + 6 + 4, "DECIMAL(18,6)"),
            ((39 << 16) + 4, "VARCHAR"),
            ((18 << 16) + 2047 + 4, "VARCHAR"),
        ] {
            col.modifier = modifier;
            assert_eq!(DuckDbDestination::column_type(col), expected);
        }
    }

    #[test]
    fn build_update_sql_composite_primary_key() {
        let d = dest();
        let s = make_schema(vec![
            ("a", Type::INT4, true),
            ("b", Type::INT4, true),
            ("v", Type::VARCHAR, false),
        ]);
        let row = TableRow {
            values: vec![Cell::I32(1), Cell::I32(2), Cell::String("x".into())],
        };
        let sql = d
            .build_update_sql("public", "t", &s.column_schemas, &row, None, |_| false)
            .unwrap();
        assert_eq!(
            sql,
            "UPDATE \"public\".\"t\" SET \"v\" = 'x' WHERE \"a\" = 1 AND \"b\" = 2"
        );
    }

    // --- build_delete_sql ---

    #[test]
    fn build_delete_sql_basic() {
        let d = dest();
        let s = make_schema(vec![("id", Type::INT4, true), ("name", Type::VARCHAR, false)]);
        let row = TableRow {
            values: vec![Cell::I32(7), Cell::String("ignored".into())],
        };
        let sql = d
            .build_delete_sql("public", "t", &s.column_schemas, &row)
            .unwrap();
        assert_eq!(sql, "DELETE FROM \"public\".\"t\" WHERE \"id\" = 7");
    }

    #[test]
    fn build_delete_sql_no_primary_key_returns_none() {
        let d = dest();
        let s = make_schema(vec![("a", Type::INT4, false)]);
        let row = TableRow {
            values: vec![Cell::I32(1)],
        };
        assert!(d
            .build_delete_sql("public", "t", &s.column_schemas, &row)
            .is_none());
    }

    #[test]
    fn build_delete_sql_composite_primary_key() {
        let d = dest();
        let s = make_schema(vec![
            ("a", Type::INT4, true),
            ("b", Type::INT4, true),
            ("v", Type::VARCHAR, false),
        ]);
        let row = TableRow {
            values: vec![Cell::I32(1), Cell::I32(2), Cell::String("x".into())],
        };
        let sql = d
            .build_delete_sql("public", "t", &s.column_schemas, &row)
            .unwrap();
        assert_eq!(
            sql,
            "DELETE FROM \"public\".\"t\" WHERE \"a\" = 1 AND \"b\" = 2"
        );
    }

    // --- unsent (unchanged TOAST) columns ---

    #[test]
    fn build_update_sql_leaves_unsent_columns_alone() {
        let d = dest();
        let s = make_schema(vec![
            ("id", Type::INT4, true),
            ("big", Type::TEXT, false),
            ("n", Type::INT4, false),
        ]);
        let new = TableRow {
            values: vec![Cell::I32(1), Cell::String(String::new()), Cell::I32(2)],
        };
        let old = TableRow {
            values: vec![Cell::I32(1), Cell::Null, Cell::I32(0)],
        };
        let sql = d
            .build_update_sql("public", "t", &s.column_schemas, &new, Some(&old), |i| i == 1)
            .unwrap();
        assert_eq!(
            sql,
            r#"UPDATE "public"."t" SET "id" = 1, "n" = 2 WHERE "id" = 1"#
        );
    }

    #[test]
    fn build_update_sql_with_only_unsent_columns_is_valid() {
        let d = dest();
        let s = make_schema(vec![("id", Type::INT4, true), ("big", Type::TEXT, false)]);
        let new = TableRow {
            values: vec![Cell::I32(1), Cell::String(String::new())],
        };
        let sql = d
            .build_update_sql("public", "t", &s.column_schemas, &new, None, |i| i == 1)
            .unwrap();
        assert_eq!(sql, r#"UPDATE "public"."t" SET "id" = 1 WHERE "id" = 1"#);
    }

    // --- relation_schema ---

    #[test]
    fn identity_full_keeps_the_catalog_primary_key() {
        let catalog = make_schema(vec![("id", Type::INT4, true), ("v", Type::TEXT, false)]);
        let relation = make_schema(vec![("id", Type::INT4, true), ("v", Type::TEXT, true)]);
        let got = DuckDbDestination::relation_schema(Some(&catalog), &relation);
        assert_eq!(got, catalog);
    }

    #[test]
    fn identity_index_columns_are_used_for_matching() {
        let catalog = make_schema(vec![("id", Type::INT4, true), ("code", Type::TEXT, false)]);
        let relation = make_schema(vec![("id", Type::INT4, false), ("code", Type::TEXT, true)]);
        let got = DuckDbDestination::relation_schema(Some(&catalog), &relation);
        assert!(!got.column_schemas[0].primary);
        assert!(got.column_schemas[1].primary);
    }

    #[test]
    fn relation_columns_unknown_to_the_catalog_are_kept() {
        let catalog = make_schema(vec![("id", Type::INT4, true)]);
        let relation = make_schema(vec![("id", Type::INT4, true), ("extra", Type::INT8, true)]);
        let got = DuckDbDestination::relation_schema(Some(&catalog), &relation);
        assert_eq!(got.column_schemas.len(), 2);
        assert!(got.column_schemas[0].primary);
        assert!(!got.column_schemas[1].primary);
    }

    #[test]
    fn null_key_values_match_null() {
        let d = dest();
        let s = make_schema(vec![("a", Type::INT4, true), ("b", Type::INT4, true)]);
        let row = TableRow {
            values: vec![Cell::I32(1), Cell::Null],
        };
        let sql = d
            .build_delete_sql("public", "t", &s.column_schemas, &row)
            .unwrap();
        assert_eq!(
            sql,
            r#"DELETE FROM "public"."t" WHERE "a" = 1 AND "b" IS NULL"#
        );
    }
}
