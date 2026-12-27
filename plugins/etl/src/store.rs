use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use etl_lib::error::{EtlResult, ErrorKind};
use etl_lib::state::table::{RetryPolicy, TableReplicationPhase};
use etl_lib::store::cleanup::CleanupStore;
use etl_lib::store::schema::SchemaStore;
use etl_lib::store::state::StateStore;
use etl_postgres::types::{TableId, TableSchema};
use tokio::sync::Mutex as TokioMutex;

use crate::destination::DuckDbDestination;
use crate::pipeline_registry;
use crate::state::{StateDb, TableState};

/// Schema cache shared between store and destination for snapshot writes.
pub type SchemaCache = Arc<Mutex<HashMap<TableId, TableSchema>>>;

/// How the target of a table is prepared when its synchronisation starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetPolicy {
    /// Use an existing target as it is (`cdc_only`).
    Attach,
    /// Create the target; only one that this pipeline created may be replaced.
    Create,
    /// Replace whatever is there (`resync=true`).
    Replace,
}

/// State, schema, and cleanup store. Persists to trexsql metadata tables when
/// built with [`DuckDbStore::with_state`], otherwise keeps everything in memory.
#[derive(Clone)]
pub struct DuckDbStore {
    pipeline_name: String,
    inner: Arc<TokioMutex<Inner>>,
    schemas: SchemaCache,
    db: Option<(StateDb, TargetPolicy)>,
}

struct Inner {
    table_replication_states: BTreeMap<TableId, TableReplicationPhase>,
    table_state_history: HashMap<TableId, Vec<TableReplicationPhase>>,
    table_schemas: HashMap<TableId, Arc<TableSchema>>,
    table_mappings: HashMap<TableId, String>,
}

impl DuckDbStore {
    pub fn new(
        pipeline_name: String,
        schemas: SchemaCache,
    ) -> Self {
        Self {
            pipeline_name,
            inner: Arc::new(TokioMutex::new(Inner {
                table_replication_states: BTreeMap::new(),
                table_state_history: HashMap::new(),
                table_schemas: HashMap::new(),
                table_mappings: HashMap::new(),
            })),
            schemas,
            db: None,
        }
    }

    /// A store that continues from `tables` and persists every change to `db`.
    pub fn with_state(
        pipeline_name: String,
        schemas: SchemaCache,
        db: StateDb,
        policy: TargetPolicy,
        tables: &BTreeMap<TableId, TableState>,
    ) -> Self {
        let mut store = Self::new(pipeline_name, schemas.clone());
        store.db = Some((db, policy));
        let mut cache = schemas.lock().unwrap_or_else(|e| e.into_inner());
        // The store was just created, so nothing else holds the lock.
        if let Ok(mut inner) = store.inner.try_lock() {
            for (id, table) in tables {
                inner
                    .table_replication_states
                    .insert(*id, table.phase.clone());
                if let Some(schema) = &table.schema {
                    cache.insert(*id, schema.clone());
                    inner.table_schemas.insert(*id, Arc::new(schema.clone()));
                }
            }
        }
        store
    }

    fn save_phase(&self, table_id: TableId, phase: &TableReplicationPhase) -> EtlResult<()> {
        let Some((db, _)) = &self.db else {
            return Ok(());
        };
        if let TableReplicationPhase::Errored { reason, solution, retry_policy } = phase {
            // etl-lib retries these itself and then restores the previous phase.
            if matches!(retry_policy, RetryPolicy::TimedRetry { .. }) {
                return Ok(());
            }
            let solution = solution.as_deref().map_or(String::new(), |s| format!(" ({s})"));
            let table = self
                .schemas
                .lock()
                .ok()
                .and_then(|s| s.get(&table_id).map(|s| s.name.to_string()))
                .unwrap_or_else(|| table_id.to_string());
            pipeline_registry::registry().set_table_error(
                &self.pipeline_name,
                &format!("Table {table} stopped replicating: {reason}{solution}"),
            );
        }
        db.save_phase(table_id, phase).map_err(to_etl_error)
    }

    fn target_ddl(&self, schema: &TableSchema, policy: TargetPolicy) -> EtlResult<Vec<String>> {
        let mut ddl = vec![DuckDbDestination::build_ensure_schema_sql(&schema.name.schema)];
        if policy != TargetPolicy::Attach {
            let (db, _) = self.db.as_ref().ok_or_else(|| to_etl_error("no state database"))?;
            if policy == TargetPolicy::Create {
                db.check_target(&schema.name.schema, &schema.name.name)
                    .map_err(to_etl_error)?;
            }
            // Recreating the target removes rows of an earlier, unfinished copy.
            ddl.push(DuckDbDestination::build_drop_table_sql(schema));
        }
        ddl.push(DuckDbDestination::build_ensure_table_sql(schema));
        Ok(ddl)
    }
}

fn to_etl_error(e: impl std::fmt::Display) -> etl_lib::error::EtlError {
    etl_lib::error::EtlError::from((ErrorKind::DestinationError, "store operation failed", e.to_string()))
}

impl StateStore for DuckDbStore {
    async fn get_table_replication_state(
        &self,
        table_id: TableId,
    ) -> EtlResult<Option<TableReplicationPhase>> {
        let inner = self.inner.lock().await;
        Ok(inner.table_replication_states.get(&table_id).cloned())
    }

    async fn get_table_replication_states(
        &self,
    ) -> EtlResult<BTreeMap<TableId, TableReplicationPhase>> {
        let inner = self.inner.lock().await;
        Ok(inner.table_replication_states.clone())
    }

    async fn load_table_replication_states(&self) -> EtlResult<usize> {
        let inner = self.inner.lock().await;
        Ok(inner.table_replication_states.len())
    }

    async fn update_table_replication_states(
        &self,
        updates: Vec<(TableId, TableReplicationPhase)>,
    ) -> EtlResult<()> {
        let mut inner = self.inner.lock().await;

        for (table_id, state) in updates {
            self.save_phase(table_id, &state)?;
            if let Some(current) = inner.table_replication_states.get(&table_id).cloned() {
                inner
                    .table_state_history
                    .entry(table_id)
                    .or_default()
                    .push(current);
            }
            inner.table_replication_states.insert(table_id, state);
        }

        Ok(())
    }

    async fn rollback_table_replication_state(
        &self,
        table_id: TableId,
    ) -> EtlResult<TableReplicationPhase> {
        let mut inner = self.inner.lock().await;

        let previous = inner
            .table_state_history
            .get_mut(&table_id)
            .and_then(|h| h.pop())
            .ok_or_else(|| {
                etl_lib::error::EtlError::from((
                    ErrorKind::StateRollbackError,
                    "no previous state to rollback to",
                ))
            })?;

        self.save_phase(table_id, &previous)?;
        inner
            .table_replication_states
            .insert(table_id, previous.clone());

        Ok(previous)
    }

    async fn get_table_mapping(
        &self,
        source_table_id: &TableId,
    ) -> EtlResult<Option<String>> {
        let inner = self.inner.lock().await;
        Ok(inner.table_mappings.get(source_table_id).cloned())
    }

    async fn get_table_mappings(&self) -> EtlResult<HashMap<TableId, String>> {
        let inner = self.inner.lock().await;
        Ok(inner.table_mappings.clone())
    }

    async fn load_table_mappings(&self) -> EtlResult<usize> {
        let inner = self.inner.lock().await;
        Ok(inner.table_mappings.len())
    }

    async fn store_table_mapping(
        &self,
        source_table_id: TableId,
        destination_table_id: String,
    ) -> EtlResult<()> {
        let mut inner = self.inner.lock().await;
        inner
            .table_mappings
            .insert(source_table_id, destination_table_id);

        Ok(())
    }
}

impl SchemaStore for DuckDbStore {
    async fn get_table_schema(
        &self,
        table_id: &TableId,
    ) -> EtlResult<Option<Arc<TableSchema>>> {
        let inner = self.inner.lock().await;
        Ok(inner.table_schemas.get(table_id).cloned())
    }

    async fn get_table_schemas(&self) -> EtlResult<Vec<Arc<TableSchema>>> {
        let inner = self.inner.lock().await;
        Ok(inner.table_schemas.values().cloned().collect())
    }

    async fn load_table_schemas(&self) -> EtlResult<usize> {
        let inner = self.inner.lock().await;
        Ok(inner.table_schemas.len())
    }

    async fn store_table_schema(&self, table_schema: TableSchema) -> EtlResult<()> {
        if let Some((db, policy)) = &self.db {
            let ddl = self.target_ddl(&table_schema, *policy)?;
            db.begin_table(&table_schema, &ddl, *policy != TargetPolicy::Attach)
                .map_err(to_etl_error)?;
        }

        if let Ok(mut cache) = self.schemas.lock() {
            cache.insert(table_schema.id, table_schema.clone());
        }

        let mut inner = self.inner.lock().await;
        inner
            .table_schemas
            .insert(table_schema.id, Arc::new(table_schema));
        Ok(())
    }
}

impl CleanupStore for DuckDbStore {
    async fn cleanup_table_state(&self, table_id: TableId) -> EtlResult<()> {
        if let Some((db, _)) = &self.db {
            db.delete_table(table_id).map_err(to_etl_error)?;
        }

        let mut inner = self.inner.lock().await;
        inner.table_replication_states.remove(&table_id);
        inner.table_state_history.remove(&table_id);
        inner.table_schemas.remove(&table_id);
        inner.table_mappings.remove(&table_id);
        Ok(())
    }
}
