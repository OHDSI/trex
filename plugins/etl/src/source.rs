//! Decides, before a CDC pipeline starts, whether it continues from its stored
//! progress or starts over, and brings the replication slots in line with that.

use std::collections::BTreeMap;
use std::time::Duration;

use etl_config::shared::{IntoConnectOptions, PgConnectionConfig};
use etl_lib::state::table::{RetryPolicy, TableReplicationPhase};
use etl_postgres::types::{TableId, TableName};
use sqlx::postgres::{PgConnectOptions, PgConnection};
use sqlx::{ConnectOptions, Row};

use crate::sql::quote_ident;
use crate::state::{local_table_exists, StateDb, TableState};

/// Releases before per-pipeline ids ran every pipeline with this id.
const LEGACY_PIPELINE_ID: u64 = 1;

/// How long to wait for the previous connection to release a slot.
const SLOT_RELEASE_TIMEOUT: Duration = Duration::from_secs(10);

/// Pipeline id for a new pipeline. It names the replication slots, so it is
/// derived from the name: a pipeline whose state was lost finds its old slot.
pub fn derive_pipeline_id(pipeline_name: &str) -> u64 {
    // 64-bit FNV-1a, limited to the positive BIGINT range.
    let hash = pipeline_name
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
    (hash >> 1).max(LEGACY_PIPELINE_ID + 1)
}

fn apply_slot(id: u64) -> String {
    format!("supabase_etl_apply_{id}")
}

fn table_sync_prefix(id: u64) -> String {
    format!("supabase_etl_table_sync_{id}_")
}

#[derive(Debug, Clone)]
struct Slot {
    name: String,
    active: bool,
    here: bool,
    lost: bool,
}

struct PublishedTable {
    id: TableId,
    name: TableName,
    has_primary_key: bool,
}

pub struct Prepared {
    pub pipeline_id: u64,
    pub tables: BTreeMap<TableId, TableState>,
}

pub struct Request<'a> {
    pub pipeline_name: &'a str,
    pub publication: &'a str,
    pub copies: bool,
    pub resync: bool,
}

fn resync_hint(what: &str) -> String {
    format!("{what}. Add resync=true to the connection string to start over with a new copy")
}

/// Turns stored states into the states to start with.
///
/// A copy that did not finish starts again. So does a table that failed, because
/// its later changes were skipped; without a copy that would leave a gap.
fn resume_states(tables: &mut BTreeMap<TableId, TableState>, copies: bool) -> Result<(), String> {
    for (id, table) in tables.iter_mut() {
        let unfinished = matches!(
            table.phase,
            TableReplicationPhase::Init | TableReplicationPhase::DataSync
        );
        match table.error.take() {
            Some(error) if !unfinished && !copies => {
                return Err(resync_hint(&format!(
                    "Table {} stopped replicating and has missed changes: {error}. Start the \
                     pipeline in copy_and_cdc mode to copy it again",
                    table
                        .schema
                        .as_ref()
                        .map_or_else(|| id.to_string(), |s| s.name.to_string()),
                )));
            }
            None if !unfinished => {}
            _ => table.phase = TableReplicationPhase::Init,
        }
    }
    Ok(())
}

async fn slots(conn: &mut PgConnection, id: u64) -> Result<Vec<Slot>, sqlx::Error> {
    // wal_status does not exist before PostgreSQL 13.
    let rows = sqlx::query(
        "SELECT slot_name::text, active, database = current_database() AS here,
                coalesce(to_jsonb(s) ->> 'wal_status', '') = 'lost' AS lost
         FROM pg_replication_slots s
         WHERE slot_name = $1 OR starts_with(slot_name::text, $2)",
    )
    .bind(apply_slot(id))
    .bind(table_sync_prefix(id))
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(Slot {
                name: row.try_get(0)?,
                active: row.try_get(1)?,
                here: row.try_get(2)?,
                lost: row.try_get(3)?,
            })
        })
        .collect()
}

async fn drop_slot(conn: &mut PgConnection, name: &str) -> Result<(), String> {
    sqlx::query("SELECT pg_drop_replication_slot($1)")
        .bind(name)
        .execute(conn)
        .await
        .map(|_| ())
        .map_err(|e| format!("Failed to drop replication slot '{name}': {e}"))
}

async fn published_tables(
    conn: &mut PgConnection,
    publication: &str,
) -> Result<Vec<PublishedTable>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT c.oid::int8, n.nspname::text, c.relname::text,
                EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary)
         FROM pg_publication_tables p
         JOIN pg_namespace n ON n.nspname = p.schemaname
         JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = p.tablename
         WHERE p.pubname = $1",
    )
    .bind(publication)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(PublishedTable {
                id: TableId::new(row.try_get::<i64, _>(0)? as u32),
                name: TableName::new(row.try_get(1)?, row.try_get(2)?),
                has_primary_key: row.try_get(3)?,
            })
        })
        .collect()
}

/// Removes the slots that releases sharing one pipeline id left behind; nothing
/// reads them any more, so they would hold back WAL forever.
async fn drop_legacy_slots(conn: &mut PgConnection) -> Result<(), String> {
    let left: Vec<_> = slots(conn, LEGACY_PIPELINE_ID)
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|s| s.here && !s.active)
        .collect();
    if left.is_empty() {
        return Ok(());
    }
    // Only those releases created this table. Supabase's own replicator names its
    // slots the same way and keeps its state in the source database.
    let ran_here = local_table_exists("main", "_etl_checkpoints")?;
    let foreign: bool = sqlx::query("SELECT to_regclass('etl.replication_state') IS NOT NULL")
        .fetch_one(&mut *conn)
        .await
        .and_then(|row| row.try_get(0))
        .map_err(|e| e.to_string())?;
    for slot in left {
        if ran_here && !foreign {
            drop_slot(conn, &slot.name).await?;
            eprintln!("etl: dropped unused replication slot '{}'", slot.name);
        } else {
            eprintln!(
                "etl: replication slot '{0}' is inactive and may be left over from an earlier \
                 release. If nothing else uses it, drop it on the source: \
                 SELECT pg_drop_replication_slot('{0}')",
                slot.name
            );
        }
    }
    Ok(())
}

pub async fn prepare(
    db: &StateDb,
    config: &PgConnectionConfig,
    request: Request<'_>,
) -> Result<Prepared, String> {
    let source_error = |e: sqlx::Error| format!("Failed to query the source database: {e}");
    let options: PgConnectOptions = config.with_db(None);
    let mut conn = options
        .connect()
        .await
        .map_err(|e| format!("Failed to connect to the source database: {e}"))?;

    let stored_id = db.pipeline_id()?;
    let pipeline_id = stored_id.unwrap_or_else(|| derive_pipeline_id(request.pipeline_name));
    let mut tables = if request.resync {
        BTreeMap::new()
    } else {
        db.tables()?
    };
    resume_states(&mut tables, request.copies)?;

    let published = published_tables(&mut conn, request.publication)
        .await
        .map_err(source_error)?;
    let mut without_key = Vec::new();
    for table in &published {
        let started = tables
            .get(&table.id)
            .is_some_and(|t| t.phase != TableReplicationPhase::Init);
        if started {
            continue;
        }
        if !table.has_primary_key {
            without_key.push(table);
        } else if request.copies && !request.resync {
            db.check_target(&table.name.schema, &table.name.name)?;
        }
    }

    // Wait for a connection that is still closing before judging the slots.
    let deadline = tokio::time::Instant::now() + SLOT_RELEASE_TIMEOUT;
    let own_slots = loop {
        let found = slots(&mut conn, pipeline_id).await.map_err(source_error)?;
        let Some(active) = found.iter().find(|s| s.active) else {
            break found;
        };
        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "Replication slot '{}' is in use by another connection. Pipeline names must be \
                 unique among all Trex instances that replicate from the same server",
                active.name
            ));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    if let Some(slot) = own_slots.iter().find(|s| !s.here) {
        return Err(format!(
            "Replication slot '{}' belongs to another database of the source server. Use a \
             different pipeline name for each source database",
            slot.name
        ));
    }

    let has_progress = |tables: &BTreeMap<TableId, TableState>| {
        tables
            .values()
            .any(|t| t.phase != TableReplicationPhase::Init)
    };
    let apply_name = apply_slot(pipeline_id);
    let apply = own_slots.iter().find(|s| s.name == apply_name);
    if has_progress(&tables) {
        match apply {
            None => {
                return Err(resync_hint(&format!(
                    "Replication slot '{apply_name}' no longer exists on the source, so changes \
                     made since the pipeline last ran are lost"
                )))
            }
            Some(slot) if slot.lost => {
                return Err(resync_hint(&format!(
                    "The source has removed WAL that replication slot '{apply_name}' still \
                     needed, so changes made since the pipeline last ran are lost"
                )))
            }
            Some(_) => {}
        }
    }

    // A finished copy continues from its own slot; without it the changes made
    // since the copy are gone.
    for (id, table) in tables.iter_mut() {
        let slot = format!("{}{}", table_sync_prefix(pipeline_id), id.0);
        if table.phase == TableReplicationPhase::FinishedCopy
            && !own_slots.iter().any(|s| s.name == slot && !s.lost)
        {
            if !request.copies {
                return Err(resync_hint(&format!(
                    "Replication slot '{slot}' no longer exists on the source, so changes made \
                     since the pipeline last ran are lost"
                )));
            }
            table.phase = TableReplicationPhase::Init;
        }
    }

    // Everything checks out: change stored state first, so that an interruption
    // leaves at most unused slots, which the next start removes.
    if request.resync {
        db.delete_tables()?;
    }
    for (id, table) in &tables {
        if table.phase == TableReplicationPhase::Init {
            db.save_phase(*id, &table.phase)?;
        }
    }
    if stored_id.is_none() {
        drop_legacy_slots(&mut conn).await?;
        db.save_pipeline_id(pipeline_id)?;
    }
    let resumes = has_progress(&tables);
    for slot in &own_slots {
        let needed = if slot.name == apply_name {
            resumes
        } else {
            tables.iter().any(|(id, t)| {
                t.phase == TableReplicationPhase::FinishedCopy
                    && slot.name == format!("{}{}", table_sync_prefix(pipeline_id), id.0)
            })
        };
        if !needed {
            drop_slot(&mut conn, &slot.name).await?;
        }
    }

    if !resumes {
        // etl-lib creates a missing slot only if no table is marked as failed, which
        // the tables without a primary key are.
        sqlx::query("SELECT pg_create_logical_replication_slot($1, 'pgoutput')")
            .bind(&apply_name)
            .execute(&mut conn)
            .await
            .map_err(|e| format!("Failed to create replication slot '{apply_name}': {e}"))?;
    }

    // etl-lib would fail these after creating a slot that nothing reads.
    for table in without_key {
        let reason = format!(
            "Table {}.{} has no primary key and is not replicated",
            quote_ident(&table.name.schema),
            quote_ident(&table.name.name)
        );
        crate::pipeline_registry::registry().set_table_error(request.pipeline_name, &reason);
        tables.insert(
            table.id,
            TableState {
                phase: TableReplicationPhase::Errored {
                    reason: reason.clone(),
                    solution: None,
                    retry_policy: RetryPolicy::ManualRetry,
                },
                error: Some(reason),
                schema: None,
                applied: Default::default(),
            },
        );
    }

    Ok(Prepared {
        pipeline_id,
        tables,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(phase: TableReplicationPhase, error: Option<&str>) -> TableState {
        TableState {
            phase,
            error: error.map(str::to_string),
            schema: None,
            applied: Default::default(),
        }
    }

    fn resumed(
        phase: TableReplicationPhase,
        error: Option<&str>,
        copies: bool,
    ) -> Result<TableReplicationPhase, String> {
        let id = TableId::new(1);
        let mut tables = BTreeMap::from([(id, table(phase, error))]);
        resume_states(&mut tables, copies)?;
        Ok(tables[&id].phase.clone())
    }

    #[test]
    fn pipeline_ids_are_stable_and_distinct() {
        // Changing these would orphan the slots of existing pipelines.
        assert_eq!(derive_pipeline_id("orders"), derive_pipeline_id("orders"));
        assert_eq!(derive_pipeline_id(""), 0xcbf2_9ce4_8422_2325 >> 1);
        assert_ne!(derive_pipeline_id("orders"), derive_pipeline_id("orders2"));
        assert!(i64::try_from(derive_pipeline_id("orders")).is_ok());
    }

    #[test]
    fn slot_names_fit_the_postgres_limit() {
        let name = format!("{}{}", table_sync_prefix(i64::MAX as u64), u32::MAX);
        assert!(name.len() <= 63, "{name}");
    }

    #[test]
    fn finished_tables_continue() {
        for phase in [
            TableReplicationPhase::FinishedCopy,
            TableReplicationPhase::Ready,
        ] {
            assert_eq!(resumed(phase.clone(), None, true).unwrap(), phase);
            assert_eq!(resumed(phase.clone(), None, false).unwrap(), phase);
        }
    }

    #[test]
    fn an_unfinished_copy_starts_again() {
        let got = resumed(TableReplicationPhase::DataSync, None, true).unwrap();
        assert_eq!(got, TableReplicationPhase::Init);
    }

    #[test]
    fn a_failed_table_is_copied_again_or_refused() {
        let got = resumed(TableReplicationPhase::Ready, Some("schema changed"), true).unwrap();
        assert_eq!(got, TableReplicationPhase::Init);
        let err = resumed(TableReplicationPhase::Ready, Some("schema changed"), false).unwrap_err();
        assert!(
            err.contains("schema changed") && err.contains("resync=true"),
            "{err}"
        );
    }
}
