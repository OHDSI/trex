//! Durable replication state, kept in the same database as the replicated tables
//! so that rows and progress commit together.

use std::collections::BTreeMap;

use etl_lib::state::table::TableReplicationPhase;
use etl_lib::types::{PgLsn, Type};
use etl_postgres::types::{ColumnSchema, TableId, TableName, TableSchema};
use serde::{Deserialize, Serialize};

use crate::sql::{catalog_lock, quote_ident, quote_literal, Session};

/// Position of a change in a table's stream. Rows written by one multi-row insert
/// share both LSNs, so `count` numbers the changes at the same LSN.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Position {
    pub commit_lsn: u64,
    pub start_lsn: u64,
    pub count: u64,
}

impl Position {
    /// Position of the next change, given its LSNs.
    pub fn next(self, commit_lsn: PgLsn, start_lsn: PgLsn) -> Self {
        let (commit_lsn, start_lsn) = (commit_lsn.into(), start_lsn.into());
        let same = self.commit_lsn == commit_lsn && self.start_lsn == start_lsn;
        Self {
            commit_lsn,
            start_lsn,
            count: if same { self.count + 1 } else { 1 },
        }
    }
}

#[derive(Debug, Clone)]
pub struct TableState {
    pub phase: TableReplicationPhase,
    /// Set when the table stopped replicating; `phase` is then the last good one.
    pub error: Option<String>,
    pub schema: Option<TableSchema>,
    pub applied: Position,
}

/// The stored state of one pipeline.
#[derive(Debug, Clone)]
pub struct StateDb {
    pipeline_name: String,
}

impl StateDb {
    pub fn open(pipeline_name: &str) -> Result<Self, String> {
        let _guard = catalog_lock();
        Session::open()?.execute(
            "CREATE TABLE IF NOT EXISTS _etl_pipelines (
                pipeline_name VARCHAR,
                pipeline_id BIGINT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS _etl_table_states (
                pipeline_name VARCHAR,
                source_table_id BIGINT,
                phase VARCHAR,
                sync_done_lsn UBIGINT,
                error VARCHAR,
                target_schema VARCHAR,
                target_table VARCHAR,
                source_columns VARCHAR,
                applied_commit_lsn UBIGINT DEFAULT 0,
                applied_start_lsn UBIGINT DEFAULT 0,
                applied_count UBIGINT DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS _etl_target_tables (
                pipeline_name VARCHAR,
                target_schema VARCHAR,
                target_table VARCHAR
            );",
        )?;
        Ok(Self {
            pipeline_name: pipeline_name.to_string(),
        })
    }

    fn name(&self) -> String {
        quote_literal(&self.pipeline_name)
    }

    fn table_filter(&self, id: TableId) -> String {
        format!(
            "pipeline_name = {} AND source_table_id = {}",
            self.name(),
            id.0
        )
    }

    pub fn pipeline_id(&self) -> Result<Option<u64>, String> {
        let rows = Session::open()?.query(&format!(
            "SELECT pipeline_id::VARCHAR FROM _etl_pipelines WHERE pipeline_name = {}",
            self.name()
        ))?;
        match rows.first().and_then(|r| r[0].as_deref()) {
            Some(id) => id
                .parse()
                .map(Some)
                .map_err(|e| format!("invalid pipeline id: {e}")),
            None => Ok(None),
        }
    }

    pub fn save_pipeline_id(&self, id: u64) -> Result<(), String> {
        Session::open()?
            .execute(&format!(
                "INSERT INTO _etl_pipelines (pipeline_name, pipeline_id) VALUES ({}, {id})",
                self.name()
            ))
            .map(|_| ())
    }

    pub fn tables(&self) -> Result<BTreeMap<TableId, TableState>, String> {
        let rows = Session::open()?.query(&format!(
            "SELECT source_table_id::VARCHAR, phase, sync_done_lsn::VARCHAR, error, target_schema,
                    target_table, source_columns, applied_commit_lsn::VARCHAR,
                    applied_start_lsn::VARCHAR, applied_count::VARCHAR
             FROM _etl_table_states WHERE pipeline_name = {}",
            self.name()
        ))?;
        rows.into_iter()
            .map(|row| {
                let number = |i: usize| -> Result<u64, String> {
                    row[i].as_deref().map_or(Ok(0), |v| {
                        v.parse().map_err(|e| format!("invalid stored state: {e}"))
                    })
                };
                let schema = match (&row[4], &row[5], &row[6]) {
                    (Some(schema), Some(table), Some(columns)) => Some(TableSchema {
                        id: TableId::new(number(0)? as u32),
                        name: TableName::new(schema.clone(), table.clone()),
                        column_schemas: columns_from_json(columns)?,
                    }),
                    _ => None,
                };
                Ok((
                    TableId::new(number(0)? as u32),
                    TableState {
                        phase: phase_from_parts(row[1].as_deref().unwrap_or_default(), number(2)?)?,
                        error: row[3].clone(),
                        schema,
                        applied: Position {
                            commit_lsn: number(7)?,
                            start_lsn: number(8)?,
                            count: number(9)?,
                        },
                    },
                ))
            })
            .collect()
    }

    /// Stores a phase. A failed table keeps its last good phase next to the error.
    pub fn save_phase(&self, id: TableId, phase: &TableReplicationPhase) -> Result<(), String> {
        let (phase, lsn) = match phase {
            TableReplicationPhase::Errored { reason, .. } => {
                return self.upsert(id, "init", &format!("error = {}", quote_literal(reason)));
            }
            TableReplicationPhase::Init => ("init", None),
            TableReplicationPhase::DataSync => ("data_sync", None),
            TableReplicationPhase::FinishedCopy => ("finished_copy", None),
            TableReplicationPhase::SyncDone { lsn } => ("sync_done", Some(u64::from(*lsn))),
            TableReplicationPhase::Ready => ("ready", None),
            // Only meaningful while the table's worker runs.
            TableReplicationPhase::SyncWait { .. } | TableReplicationPhase::Catchup { .. } => {
                return Ok(())
            }
        };
        let lsn = lsn.map_or("NULL".to_string(), |l| l.to_string());
        self.upsert(
            id,
            phase,
            &format!("phase = '{phase}', sync_done_lsn = {lsn}, error = NULL"),
        )
    }

    fn upsert(&self, id: TableId, initial_phase: &str, assignments: &str) -> Result<(), String> {
        Session::open()?.transaction(|s| {
            s.execute(&format!(
                "INSERT INTO _etl_table_states (pipeline_name, source_table_id, phase)
                 SELECT {name}, {id}, '{initial_phase}' WHERE NOT EXISTS
                     (SELECT 1 FROM _etl_table_states WHERE {filter})",
                name = self.name(),
                id = id.0,
                filter = self.table_filter(id),
            ))?;
            s.execute(&format!(
                "UPDATE _etl_table_states SET {assignments} WHERE {}",
                self.table_filter(id)
            ))
            .map(|_| ())
        })
    }

    pub fn delete_table(&self, id: TableId) -> Result<(), String> {
        Session::open()?
            .execute(&format!(
                "DELETE FROM _etl_table_states WHERE {}",
                self.table_filter(id)
            ))
            .map(|_| ())
    }

    pub fn delete_tables(&self) -> Result<(), String> {
        Session::open()?
            .execute(&format!(
                "DELETE FROM _etl_table_states WHERE pipeline_name = {}",
                self.name()
            ))
            .map(|_| ())
    }

    /// Records the source schema of a table whose synchronisation starts, together
    /// with the DDL that prepares its target.
    pub fn begin_table(
        &self,
        schema: &TableSchema,
        ddl: &[String],
        own_target: bool,
    ) -> Result<(), String> {
        let _guard = catalog_lock();
        Session::open()?.transaction(|s| {
            for statement in ddl {
                s.execute(statement)?;
            }
            if own_target {
                self.claim_target(
                    &|sql: &str| s.execute(sql).map(|_| ()),
                    &schema.name.schema,
                    &schema.name.name,
                    Some(schema.id),
                )?;
            }
            s.execute(&format!(
                "UPDATE _etl_table_states SET target_schema = {}, target_table = {},
                     source_columns = {}, applied_commit_lsn = 0, applied_start_lsn = 0,
                     applied_count = 0
                 WHERE {}",
                quote_literal(&schema.name.schema),
                quote_literal(&schema.name.name),
                quote_literal(&columns_to_json(&schema.column_schemas)?),
                self.table_filter(schema.id),
            ))
            .map(|_| ())
        })
    }

    /// Makes this pipeline the only owner of a target it is about to fill, and
    /// drops progress recorded for the previous contents.
    pub(crate) fn claim_target(
        &self,
        execute: &dyn Fn(&str) -> Result<(), String>,
        schema: &str,
        table: &str,
        current: Option<TableId>,
    ) -> Result<(), String> {
        let target = format!(
            "target_schema = {} AND target_table = {}",
            quote_literal(schema),
            quote_literal(table)
        );
        let keep = current.map_or(String::new(), |id| {
            format!(" AND NOT ({})", self.table_filter(id))
        });
        execute(&format!(
            "DELETE FROM _etl_table_states WHERE {target}{keep}"
        ))?;
        execute(&format!("DELETE FROM _etl_target_tables WHERE {target}"))?;
        execute(&format!(
            "INSERT INTO _etl_target_tables VALUES ({}, {}, {})",
            self.name(),
            quote_literal(schema),
            quote_literal(table)
        ))
    }

    /// Whether this pipeline created the target table.
    pub fn owns_target(&self, schema: &str, table: &str) -> Result<bool, String> {
        Session::open()?
            .query(&format!(
                "SELECT pipeline_name FROM _etl_target_tables
                 WHERE pipeline_name = {} AND target_schema = {} AND target_table = {}",
                self.name(),
                quote_literal(schema),
                quote_literal(table)
            ))
            .map(|rows| !rows.is_empty())
    }

    /// Fails if a copy into the table would overwrite data this pipeline did not write.
    pub fn check_target(&self, schema: &str, table: &str) -> Result<(), String> {
        if !local_table_exists(schema, table)? || self.owns_target(schema, table)? {
            return Ok(());
        }
        Err(format!(
            "Table {}.{} already exists and was not created by pipeline '{}'. Rename or drop it, \
             or add resync=true to the connection string to replace its contents",
            quote_ident(schema),
            quote_ident(table),
            self.pipeline_name
        ))
    }

    pub(crate) fn save_position(
        &self,
        session: &Session,
        id: TableId,
        applied: Position,
    ) -> Result<(), String> {
        session
            .execute(&format!(
                "UPDATE _etl_table_states SET applied_commit_lsn = {}, applied_start_lsn = {},
                     applied_count = {} WHERE {}",
                applied.commit_lsn,
                applied.start_lsn,
                applied.count,
                self.table_filter(id)
            ))
            .map(|_| ())
    }
}

/// Whether a table or view of this name exists in the current database.
pub fn local_table_exists(schema: &str, table: &str) -> Result<bool, String> {
    Session::open()?
        .query(&format!(
            "SELECT table_name FROM information_schema.tables
             WHERE table_catalog = current_database() AND lower(table_schema) = lower({})
               AND lower(table_name) = lower({})",
            quote_literal(schema),
            quote_literal(table)
        ))
        .map(|rows| !rows.is_empty())
}

#[derive(Serialize, Deserialize)]
struct StoredColumn {
    name: String,
    type_oid: u32,
    modifier: i32,
    nullable: bool,
    primary: bool,
}

fn columns_to_json(columns: &[ColumnSchema]) -> Result<String, String> {
    let stored: Vec<_> = columns
        .iter()
        .map(|c| StoredColumn {
            name: c.name.clone(),
            type_oid: c.typ.oid(),
            modifier: c.modifier,
            nullable: c.nullable,
            primary: c.primary,
        })
        .collect();
    serde_json::to_string(&stored).map_err(|e| e.to_string())
}

fn columns_from_json(json: &str) -> Result<Vec<ColumnSchema>, String> {
    let stored: Vec<StoredColumn> =
        serde_json::from_str(json).map_err(|e| format!("invalid stored table schema: {e}"))?;
    Ok(stored
        .into_iter()
        .map(|c| {
            // etl-lib treats types it does not know as TEXT.
            let typ = Type::from_oid(c.type_oid).unwrap_or(Type::TEXT);
            ColumnSchema::new(c.name, typ, c.modifier, c.nullable, c.primary)
        })
        .collect())
}

fn phase_from_parts(phase: &str, lsn: u64) -> Result<TableReplicationPhase, String> {
    Ok(match phase {
        "init" => TableReplicationPhase::Init,
        "data_sync" => TableReplicationPhase::DataSync,
        "finished_copy" => TableReplicationPhase::FinishedCopy,
        "sync_done" => TableReplicationPhase::SyncDone { lsn: lsn.into() },
        "ready" => TableReplicationPhase::Ready,
        other => return Err(format!("unknown stored table phase '{other}'")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_number_changes_at_the_same_lsn() {
        let a = Position::default().next(20.into(), 10.into());
        let b = a.next(20.into(), 10.into());
        let c = b.next(20.into(), 11.into());
        assert_eq!((a.count, b.count, c.count), (1, 2, 1));
        assert!(a < b && b < c);
        // A later transaction may contain changes written earlier.
        assert!(c < c.next(30.into(), 5.into()));
    }

    #[test]
    fn columns_survive_a_round_trip() {
        let columns = vec![
            ColumnSchema::new("id".into(), Type::INT4, -1, false, true),
            ColumnSchema::new("n\"x".into(), Type::NUMERIC, 1179658, true, false),
            ColumnSchema::new("tags".into(), Type::TEXT_ARRAY, -1, true, false),
        ];
        let json = columns_to_json(&columns).unwrap();
        assert_eq!(columns_from_json(&json).unwrap(), columns);
    }

    #[test]
    fn stored_phases_are_read_back() {
        assert_eq!(
            phase_from_parts("sync_done", 42).unwrap(),
            TableReplicationPhase::SyncDone { lsn: 42.into() }
        );
        assert_eq!(
            phase_from_parts("ready", 0).unwrap(),
            TableReplicationPhase::Ready
        );
        assert!(phase_from_parts("other", 0).is_err());
    }
}
