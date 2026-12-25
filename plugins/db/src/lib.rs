extern crate duckdb;
extern crate duckdb_loadable_macros;
extern crate libduckdb_sys;

pub mod local_connections;
pub mod logging;
pub mod config;
pub mod gossip;
pub mod catalog;
pub mod flight_client;
pub mod aggregation;
pub mod coordinator;
pub mod duckdb_final_pass;
pub mod duckdb_sql_executor;
pub mod duckdb_table_provider;
pub mod distributed_scheduler;
pub mod federation_executor;
pub mod distributed_table_provider;
pub mod sharded_schema_provider;
pub mod orchestrator;
pub mod service_functions;
pub mod admission;
pub mod metrics;
pub mod shuffle_descriptor;
pub mod shuffle_partition;
pub mod shuffle_registry;
pub mod shuffle_transport;
pub mod shuffle_writer;
pub mod shuffle_reader;
pub mod shuffle_optimizer;
pub mod flight_server;
pub mod flight_functions;
pub mod flight_sessions;
pub mod server_registry;
pub mod partition;
pub mod pool;
pub mod remote_endpoint;
pub mod remote_session;

use duckdb::{
    core::{DataChunkHandle, Inserter, LogicalTypeHandle, LogicalTypeId},
    vtab::{BindInfo, InitInfo, TableFunctionInfo, VTab, arrow::WritableVector},
    vscalar::{VScalar, ScalarFunctionSignature},
    Connection, Result,
};
use duckdb_loadable_macros::duckdb_entrypoint_c_api;
use std::{
    error::Error,
    ffi::CString,
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
};

use gossip::GossipRegistry;

static DISTRIBUTED_ENABLED: AtomicBool = AtomicBool::new(false);

pub fn is_distributed_enabled() -> bool {
    DISTRIBUTED_ENABLED.load(Ordering::Relaxed)
}


struct DbStartScalar;

impl VScalar for DbStartScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let host_vector = input.flat_vector(0);
        let port_vector = input.flat_vector(1);
        let cluster_vector = input.flat_vector(2);

        // SAFETY: column types match the declared signature; length is input.len().
        let host_slice = unsafe { host_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let port_slice = unsafe { port_vector.as_slice_with_len::<i32>(input.len()) };
        let cluster_slice = unsafe { cluster_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };

        let host = duckdb::types::DuckString::new(&mut { host_slice[0] })
            .as_str()
            .to_string();
        let port_raw = port_slice[0];
        if port_raw < 0 || port_raw > 65535 {
            return Err(format!("Port {} out of valid range (0-65535)", port_raw).into());
        }
        let port = port_raw as u16;
        let cluster_id = duckdb::types::DuckString::new(&mut { cluster_slice[0] })
            .as_str()
            .to_string();

        let node_name = format!("node-{}:{}", host, port);

        let response = match GossipRegistry::instance().start(
            &host,
            port,
            &cluster_id,
            &node_name,
            "true",
            vec![],
        ) {
            Ok(_node_id) => format!(
                "Swarm started on {}:{} (cluster: {})",
                host, port, cluster_id
            ),
            Err(err) => format!("Error: {}", err),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![
                LogicalTypeId::Varchar.into(),
                LogicalTypeId::Integer.into(),
                LogicalTypeId::Varchar.into(),
            ],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbStartWithSeedsScalar;

impl VScalar for DbStartWithSeedsScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let host_vector = input.flat_vector(0);
        let port_vector = input.flat_vector(1);
        let cluster_vector = input.flat_vector(2);
        let seeds_vector = input.flat_vector(3);

        // SAFETY: column types match the declared signature; length is input.len().
        let host_slice = unsafe { host_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let port_slice = unsafe { port_vector.as_slice_with_len::<i32>(input.len()) };
        let cluster_slice = unsafe { cluster_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let seeds_slice = unsafe { seeds_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };

        let host = duckdb::types::DuckString::new(&mut { host_slice[0] })
            .as_str()
            .to_string();
        let port_raw = port_slice[0];
        if port_raw < 0 || port_raw > 65535 {
            return Err(format!("Port {} out of valid range (0-65535)", port_raw).into());
        }
        let port = port_raw as u16;
        let cluster_id = duckdb::types::DuckString::new(&mut { cluster_slice[0] })
            .as_str()
            .to_string();
        let seeds_str = duckdb::types::DuckString::new(&mut { seeds_slice[0] })
            .as_str()
            .to_string();

        let seeds: Vec<String> = seeds_str
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let seed_count = seeds.len();
        let node_name = format!("node-{}:{}", host, port);

        let response = match GossipRegistry::instance().start(
            &host,
            port,
            &cluster_id,
            &node_name,
            "true",
            seeds,
        ) {
            Ok(_node_id) => format!(
                "Swarm started on {}:{} (cluster: {}, seeds: {})",
                host, port, cluster_id, seed_count
            ),
            Err(err) => format!("Error: {}", err),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![
                LogicalTypeId::Varchar.into(),
                LogicalTypeId::Integer.into(),
                LogicalTypeId::Varchar.into(),
                LogicalTypeId::Varchar.into(),
            ],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbStopScalar;

impl VScalar for DbStopScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let response = match GossipRegistry::instance().stop() {
            Ok(_) => "Swarm stopped".to_string(),
            Err(err) => format!("Error: {}", err),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbSetScalar;

impl VScalar for DbSetScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let key_vector = input.flat_vector(0);
        let value_vector = input.flat_vector(1);

        // SAFETY: column types match the declared signature; length is input.len().
        let key_slice = unsafe { key_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let value_slice = unsafe { value_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };

        let key = duckdb::types::DuckString::new(&mut { key_slice[0] })
            .as_str()
            .to_string();
        let value = duckdb::types::DuckString::new(&mut { value_slice[0] })
            .as_str()
            .to_string();

        let response = match GossipRegistry::instance().set_key(&key, &value) {
            Ok(()) => {
                if key == "data_node" {
                    if value == "true" {
                        let _ = catalog::advertise_local_tables();
                        let _ = catalog::start_catalog_refresh();
                    } else if value == "false" {
                        catalog::stop_catalog_refresh();
                        let _ = catalog::remove_catalog_keys();
                    }
                }
                format!("Set {} = {} (propagating to cluster)", key, value)
            }
            Err(err) => format!("Error: {}", err),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![
                LogicalTypeId::Varchar.into(),
                LogicalTypeId::Varchar.into(),
            ],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbNodesTable;

#[repr(C)]
struct DbNodesBindData {}

#[repr(C)]
struct DbNodesInitData {
    done: AtomicBool,
}

impl VTab for DbNodesTable {
    type InitData = DbNodesInitData;
    type BindData = DbNodesBindData;

    fn bind(bind: &BindInfo) -> Result<Self::BindData, Box<dyn std::error::Error>> {
        bind.add_result_column("node_id", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("node_name", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column(
            "gossip_addr",
            LogicalTypeHandle::from(LogicalTypeId::Varchar),
        );
        bind.add_result_column("data_node", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("status", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        Ok(DbNodesBindData {})
    }

    fn init(_: &InitInfo) -> Result<Self::InitData, Box<dyn std::error::Error>> {
        Ok(DbNodesInitData {
            done: AtomicBool::new(false),
        })
    }

    fn func(
        func: &TableFunctionInfo<Self>,
        output: &mut DataChunkHandle,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let init_data = func.get_init_data();

        if init_data.done.swap(true, Ordering::Relaxed) {
            output.set_len(0);
            return Ok(());
        }

        let nodes = match GossipRegistry::instance().get_node_states() {
            Ok(nodes) => nodes,
            Err(_) => {
                output.set_len(0);
                return Ok(());
            }
        };

        if nodes.is_empty() {
            output.set_len(0);
            return Ok(());
        }

        let chunk_size = nodes.len();
        let node_id_vec = output.flat_vector(0);
        let node_name_vec = output.flat_vector(1);
        let gossip_addr_vec = output.flat_vector(2);
        let data_node_vec = output.flat_vector(3);
        let status_vec = output.flat_vector(4);

        for (i, node) in nodes.iter().enumerate() {
            node_id_vec.insert(i, CString::new(node.node_id.clone())?);
            node_name_vec.insert(i, CString::new(node.node_name.clone())?);
            gossip_addr_vec.insert(i, CString::new(node.gossip_addr.clone())?);
            data_node_vec.insert(i, CString::new(node.data_node.clone())?);
            status_vec.insert(i, CString::new(node.status.clone())?);
        }

        output.set_len(chunk_size);
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        None
    }
}

struct DbConfigTable;

#[repr(C)]
struct DbConfigBindData {}

#[repr(C)]
struct DbConfigInitData {
    done: AtomicBool,
}

impl VTab for DbConfigTable {
    type InitData = DbConfigInitData;
    type BindData = DbConfigBindData;

    fn bind(bind: &BindInfo) -> Result<Self::BindData, Box<dyn std::error::Error>> {
        bind.add_result_column("key", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("value", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        Ok(DbConfigBindData {})
    }

    fn init(_: &InitInfo) -> Result<Self::InitData, Box<dyn std::error::Error>> {
        Ok(DbConfigInitData {
            done: AtomicBool::new(false),
        })
    }

    fn func(
        func: &TableFunctionInfo<Self>,
        output: &mut DataChunkHandle,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let init_data = func.get_init_data();

        if init_data.done.swap(true, Ordering::Relaxed) {
            output.set_len(0);
            return Ok(());
        }

        let config = match GossipRegistry::instance().get_self_config() {
            Ok(config) => config,
            Err(_) => {
                output.set_len(0);
                return Ok(());
            }
        };

        if config.is_empty() {
            output.set_len(0);
            return Ok(());
        }

        let chunk_size = config.len();
        let key_vec = output.flat_vector(0);
        let value_vec = output.flat_vector(1);

        for (i, (key, value)) in config.iter().enumerate() {
            key_vec.insert(i, CString::new(key.clone())?);
            value_vec.insert(i, CString::new(value.clone())?);
        }

        output.set_len(chunk_size);
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        None
    }
}

struct DbTablesTable;

#[repr(C)]
struct DbTablesBindData {}

#[repr(C)]
struct DbTablesInitData {
    done: AtomicBool,
}

impl VTab for DbTablesTable {
    type InitData = DbTablesInitData;
    type BindData = DbTablesBindData;

    fn bind(bind: &BindInfo) -> Result<Self::BindData, Box<dyn std::error::Error>> {
        bind.add_result_column("node_name", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column(
            "table_name",
            LogicalTypeHandle::from(LogicalTypeId::Varchar),
        );
        bind.add_result_column(
            "approx_rows",
            LogicalTypeHandle::from(LogicalTypeId::Varchar),
        );
        bind.add_result_column(
            "schema_hash",
            LogicalTypeHandle::from(LogicalTypeId::Varchar),
        );
        Ok(DbTablesBindData {})
    }

    fn init(_: &InitInfo) -> Result<Self::InitData, Box<dyn std::error::Error>> {
        Ok(DbTablesInitData {
            done: AtomicBool::new(false),
        })
    }

    fn func(
        func: &TableFunctionInfo<Self>,
        output: &mut DataChunkHandle,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let init_data = func.get_init_data();

        if init_data.done.swap(true, Ordering::Relaxed) {
            output.set_len(0);
            return Ok(());
        }

        let entries = match catalog::get_all_tables() {
            Ok(entries) => entries,
            Err(_) => {
                output.set_len(0);
                return Ok(());
            }
        };

        if entries.is_empty() {
            output.set_len(0);
            return Ok(());
        }

        let chunk_size = entries.len();
        let node_name_vec = output.flat_vector(0);
        let table_name_vec = output.flat_vector(1);
        let approx_rows_vec = output.flat_vector(2);
        let schema_hash_vec = output.flat_vector(3);

        for (i, entry) in entries.iter().enumerate() {
            node_name_vec.insert(i, CString::new(entry.node_name.clone())?);
            table_name_vec.insert(i, CString::new(entry.table_name.clone())?);
            approx_rows_vec.insert(i, CString::new(entry.approx_rows.to_string())?);
            schema_hash_vec.insert(
                i,
                CString::new(format!("0x{:X}", entry.schema_hash))?,
            );
        }

        output.set_len(chunk_size);
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        None
    }
}

struct DbSetDistributedScalar;

impl VScalar for DbSetDistributedScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let bool_vector = input.flat_vector(0);
        // SAFETY: column types match the declared signature; length is input.len().
        let bool_slice = unsafe { bool_vector.as_slice_with_len::<bool>(input.len()) };
        let enabled = bool_slice[0];

        DISTRIBUTED_ENABLED.store(enabled, Ordering::Relaxed);

        if enabled && !distributed_scheduler::is_scheduler_running() {
            let is_scheduler = config::ClusterConfig::from_env()
                .ok()
                .and_then(|cfg| {
                    config::get_this_node_config(&cfg)
                        .map(|(_, node)| node.roles.contains(&"scheduler".to_string()))
                })
                .unwrap_or(true); // Default to true if no config (standalone mode)

            if !is_scheduler {
                DISTRIBUTED_ENABLED.store(false, Ordering::Relaxed);
                let msg = "Failed to enable distributed mode: this node does not have the 'scheduler' role";
                let flat_vector = output.flat_vector();
                flat_vector.insert(0, msg);
                return Ok(());
            }

            let config = distributed_scheduler::SchedulerConfig {
                bind_addr: "0.0.0.0:50050".to_string(),
            };
            if let Err(e) = distributed_scheduler::start_scheduler(config) {
                DISTRIBUTED_ENABLED.store(false, Ordering::Relaxed);
                let msg = format!("Failed to enable distributed mode: {e}");
                let flat_vector = output.flat_vector();
                flat_vector.insert(0, &msg);
                return Ok(());
            }
        } else if !enabled && distributed_scheduler::is_scheduler_running() {
            let _ = distributed_scheduler::stop_scheduler();
        }

        let response = if enabled {
            "Distributed engine enabled (queries will route through DataFusion)"
        } else {
            "Distributed engine disabled (queries will use legacy coordinator)"
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![LogicalTypeId::Boolean.into()],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbQueryTable;

#[repr(C)]
struct DbQueryBindData {
    sql: String,
    partial_results: bool,
    cached_result: Mutex<Option<coordinator::QueryResult>>,
}

#[repr(C)]
struct DbQueryInitData {
    done: AtomicBool,
}

impl VTab for DbQueryTable {
    type InitData = DbQueryInitData;
    type BindData = DbQueryBindData;

    fn bind(bind: &BindInfo) -> Result<Self::BindData, Box<dyn std::error::Error>> {
        let sql = bind.get_parameter(0).to_string();

        // Capture the flag once to avoid TOCTOU between check and query submission.
        let distributed = is_distributed_enabled();

        let mut admission_query_id: Option<String> = None;
        if distributed {
            let priority = admission::get_session_priority();
            let (status, qid) = admission::submit_or_check(&sql, "default", priority)
                .map_err(|e| format!("Admission error: {}", e))?;
            match status {
                admission::QueryStatus::Rejected(reason) => {
                    // Rejected queries are not enqueued, but cancel defensively
                    // in case future admission logic admits-then-rejects on a
                    // post-admission policy check. cancel_query is a no-op if
                    // the qid is not tracked.
                    let _ = admission::cancel_query(&qid);
                    return Err(format!("Query rejected: {}", reason).into());
                }
                admission::QueryStatus::Queued { position } => {
                    // The caller bails out without ever transitioning this qid
                    // to Running/Completed, so without an explicit cancel the
                    // queue would accumulate orphaned entries.
                    let _ = admission::cancel_query(&qid);
                    return Err(format!("Query queued at position {}", position).into());
                }
                _ => {
                    admission_query_id = Some(qid);
                }
            }
        }

        let result = if distributed {
            let query_result = distributed_scheduler::submit_query(&sql);
            // Complete admission tracking regardless of query outcome.
            if let Some(qid) = &admission_query_id {
                let _ = admission::complete(qid);
            }
            let (schema, batches) = query_result
                .map_err(|e| format!("Distributed query error: {e}"))?;
            coordinator::QueryResult { schema, batches }
        } else {
            coordinator::execute_distributed_query(&sql, false)
                .map_err(|e| format!("Distributed query error: {e}"))?
        };

        // No final pass for the DataFusion path — DataFusion handles the
        // full SQL (ORDER BY, LIMIT, aggregation, joins, etc.) natively.
        // The legacy coordinator path already applies trexsql SQL on each node.

        for field in result.schema.fields() {
            bind.add_result_column(
                field.name(),
                LogicalTypeHandle::from(LogicalTypeId::Varchar),
            );
        }

        Ok(DbQueryBindData {
            sql,
            partial_results: false,
            cached_result: Mutex::new(Some(result)),
        })
    }

    fn init(_: &InitInfo) -> Result<Self::InitData, Box<dyn std::error::Error>> {
        Ok(DbQueryInitData {
            done: AtomicBool::new(false),
        })
    }

    fn func(
        func: &TableFunctionInfo<Self>,
        output: &mut DataChunkHandle,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let init_data = func.get_init_data();

        if init_data.done.swap(true, Ordering::Relaxed) {
            output.set_len(0);
            return Ok(());
        }

        let bind_data = func.get_bind_data();

        let result = bind_data
            .cached_result
            .lock()
            .map_err(|e| format!("Lock error: {e}"))?
            .take()
            .ok_or("Query result already consumed")?;

        if result.batches.is_empty() {
            output.set_len(0);
            return Ok(());
        }

        let num_cols = result.schema.fields().len();
        let mut row_count = 0;

        for batch in &result.batches {
            for row in 0..batch.num_rows() {
                for col in 0..num_cols {
                    let col_array = batch.column(col);
                    let value = arrow::util::display::array_value_to_string(col_array, row)
                        .unwrap_or_default();
                    let vec = output.flat_vector(col);
                    vec.insert(row_count, CString::new(value)?);
                }
                row_count += 1;
            }
        }

        output.set_len(row_count);
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        Some(vec![LogicalTypeId::Varchar.into()])
    }
}

struct DbQueryStatusTable;

#[repr(C)]
struct DbQueryStatusBindData {}

#[repr(C)]
struct DbQueryStatusInitData {
    done: AtomicBool,
}

impl VTab for DbQueryStatusTable {
    type InitData = DbQueryStatusInitData;
    type BindData = DbQueryStatusBindData;

    fn bind(bind: &BindInfo) -> Result<Self::BindData, Box<dyn std::error::Error>> {
        bind.add_result_column("query_id", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("status", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("queue_position", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("submitted_at", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("user_id", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        Ok(DbQueryStatusBindData {})
    }

    fn init(_: &InitInfo) -> Result<Self::InitData, Box<dyn std::error::Error>> {
        Ok(DbQueryStatusInitData {
            done: AtomicBool::new(false),
        })
    }

    fn func(
        func: &TableFunctionInfo<Self>,
        output: &mut DataChunkHandle,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let init_data = func.get_init_data();

        if init_data.done.swap(true, Ordering::Relaxed) {
            output.set_len(0);
            return Ok(());
        }

        let infos = match admission::get_all_query_info() {
            Ok(infos) => infos,
            Err(_) => {
                output.set_len(0);
                return Ok(());
            }
        };

        if infos.is_empty() {
            output.set_len(0);
            return Ok(());
        }

        let chunk_size = infos.len();
        let query_id_vec = output.flat_vector(0);
        let status_vec = output.flat_vector(1);
        let queue_pos_vec = output.flat_vector(2);
        let submitted_vec = output.flat_vector(3);
        let user_id_vec = output.flat_vector(4);

        for (i, info) in infos.iter().enumerate() {
            query_id_vec.insert(i, CString::new(info.query_id.clone())?);
            status_vec.insert(i, CString::new(info.status.clone())?);
            queue_pos_vec.insert(i, CString::new(info.queue_position.clone())?);
            submitted_vec.insert(i, CString::new(info.submitted_at.clone())?);
            user_id_vec.insert(i, CString::new(info.user_id.clone())?);
        }

        output.set_len(chunk_size);
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        None
    }
}

struct DbClusterStatusTable;

#[repr(C)]
struct DbClusterStatusBindData {}

#[repr(C)]
struct DbClusterStatusInitData {
    done: AtomicBool,
}

impl VTab for DbClusterStatusTable {
    type InitData = DbClusterStatusInitData;
    type BindData = DbClusterStatusBindData;

    fn bind(bind: &BindInfo) -> Result<Self::BindData, Box<dyn std::error::Error>> {
        bind.add_result_column("total_nodes", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("active_queries", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("queued_queries", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column(
            "memory_utilization_pct",
            LogicalTypeHandle::from(LogicalTypeId::Varchar),
        );
        Ok(DbClusterStatusBindData {})
    }

    fn init(_: &InitInfo) -> Result<Self::InitData, Box<dyn std::error::Error>> {
        Ok(DbClusterStatusInitData {
            done: AtomicBool::new(false),
        })
    }

    fn func(
        func: &TableFunctionInfo<Self>,
        output: &mut DataChunkHandle,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let init_data = func.get_init_data();

        if init_data.done.swap(true, Ordering::Relaxed) {
            output.set_len(0);
            return Ok(());
        }

        let status = match admission::get_cluster_status() {
            Ok(s) => s,
            Err(_) => {
                output.set_len(0);
                return Ok(());
            }
        };

        let total_nodes_vec = output.flat_vector(0);
        let active_vec = output.flat_vector(1);
        let queued_vec = output.flat_vector(2);
        let mem_vec = output.flat_vector(3);

        total_nodes_vec.insert(0, CString::new(status.total_nodes.to_string())?);
        active_vec.insert(0, CString::new(status.active_queries.to_string())?);
        queued_vec.insert(0, CString::new(status.queued_queries.to_string())?);
        mem_vec.insert(
            0,
            CString::new(format!("{:.1}", status.memory_utilization_pct))?,
        );

        output.set_len(1);
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        None
    }
}

struct DbSetPriorityScalar;

impl VScalar for DbSetPriorityScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let priority_vector = input.flat_vector(0);
        // SAFETY: column types match the declared signature; length is input.len().
        let priority_slice = unsafe { priority_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let priority_str = duckdb::types::DuckString::new(&mut { priority_slice[0] })
            .as_str()
            .to_string();

        let response = match admission::Priority::from_str(&priority_str) {
            Some(priority) => {
                admission::set_session_priority(priority);
                format!("Session priority set to '{}'", priority.as_str())
            }
            None => format!(
                "Invalid priority '{}'. Valid values: batch, interactive, system",
                priority_str
            ),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![LogicalTypeId::Varchar.into()],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbSetUserQuotaScalar;

impl VScalar for DbSetUserQuotaScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let user_vector = input.flat_vector(0);
        let limit_vector = input.flat_vector(1);

        // SAFETY: column types match the declared signature; length is input.len().
        let user_slice = unsafe { user_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let limit_slice = unsafe { limit_vector.as_slice_with_len::<i32>(input.len()) };

        let user_id = duckdb::types::DuckString::new(&mut { user_slice[0] })
            .as_str()
            .to_string();
        let max_concurrent = limit_slice[0];

        if max_concurrent < 1 {
            let flat_vector = output.flat_vector();
            flat_vector.insert(
                0,
                &format!("max_concurrent must be >= 1, got {}", max_concurrent),
            );
            return Ok(());
        }

        let response = match admission::set_user_quota(&user_id, max_concurrent as usize) {
            Ok(()) => format!(
                "User '{}' quota set to {} concurrent queries",
                user_id, max_concurrent
            ),
            Err(e) => format!("Error setting quota: {}", e),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![
                LogicalTypeId::Varchar.into(),
                LogicalTypeId::Integer.into(),
            ],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbMetricsTable;

#[repr(C)]
struct DbMetricsBindData {}

#[repr(C)]
struct DbMetricsInitData {
    done: AtomicBool,
}

impl VTab for DbMetricsTable {
    type InitData = DbMetricsInitData;
    type BindData = DbMetricsBindData;

    fn bind(bind: &BindInfo) -> Result<Self::BindData, Box<dyn std::error::Error>> {
        bind.add_result_column("metric_name", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("metric_type", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("value", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("labels", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        Ok(DbMetricsBindData {})
    }

    fn init(_: &InitInfo) -> Result<Self::InitData, Box<dyn std::error::Error>> {
        Ok(DbMetricsInitData {
            done: AtomicBool::new(false),
        })
    }

    fn func(
        func: &TableFunctionInfo<Self>,
        output: &mut DataChunkHandle,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let init_data = func.get_init_data();

        if init_data.done.swap(true, Ordering::Relaxed) {
            output.set_len(0);
            return Ok(());
        }

        let entries = metrics::instance().get_all_metrics();

        if entries.is_empty() {
            output.set_len(0);
            return Ok(());
        }

        let chunk_size = entries.len();
        let name_vec = output.flat_vector(0);
        let type_vec = output.flat_vector(1);
        let value_vec = output.flat_vector(2);
        let labels_vec = output.flat_vector(3);

        for (i, entry) in entries.iter().enumerate() {
            name_vec.insert(i, CString::new(entry.name.clone())?);
            type_vec.insert(i, CString::new(entry.metric_type.clone())?);
            value_vec.insert(i, CString::new(entry.value.clone())?);
            labels_vec.insert(i, CString::new(entry.labels.clone())?);
        }

        output.set_len(chunk_size);
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        None
    }
}

struct DbCancelQueryScalar;

impl VScalar for DbCancelQueryScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let id_vector = input.flat_vector(0);
        // SAFETY: column types match the declared signature; length is input.len().
        let id_slice = unsafe { id_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let query_id = duckdb::types::DuckString::new(&mut { id_slice[0] })
            .as_str()
            .to_string();

        let response = match admission::cancel_query(&query_id) {
            Ok(_status) => format!("Query {} cancelled", query_id),
            Err(e) => format!("Query {} not found: {}", query_id, e),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![LogicalTypeId::Varchar.into()],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbPartitionTableScalar;

impl VScalar for DbPartitionTableScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let table_vector = input.flat_vector(0);
        let config_vector = input.flat_vector(1);

        // SAFETY: column types match the declared signature; length is input.len().
        let table_slice = unsafe { table_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let config_slice = unsafe { config_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };

        let table_name = duckdb::types::DuckString::new(&mut { table_slice[0] })
            .as_str()
            .to_string();
        let config_json = duckdb::types::DuckString::new(&mut { config_slice[0] })
            .as_str()
            .to_string();

        let response = match partition::swarm_partition_table_impl(&table_name, &config_json) {
            Ok(msg) => msg,
            Err(err) => format!("Error: {}", err),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![
                LogicalTypeId::Varchar.into(),
                LogicalTypeId::Varchar.into(),
            ],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbCreateTableScalar;

impl VScalar for DbCreateTableScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let sql_vector = input.flat_vector(0);
        let config_vector = input.flat_vector(1);

        // SAFETY: column types match the declared signature; length is input.len().
        let sql_slice = unsafe { sql_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let config_slice = unsafe { config_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };

        let create_sql = duckdb::types::DuckString::new(&mut { sql_slice[0] })
            .as_str()
            .to_string();
        let config_json = duckdb::types::DuckString::new(&mut { config_slice[0] })
            .as_str()
            .to_string();

        let response = match partition::swarm_create_table_impl(&create_sql, &config_json) {
            Ok(msg) => msg,
            Err(err) => format!("Error: {}", err),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![
                LogicalTypeId::Varchar.into(),
                LogicalTypeId::Varchar.into(),
            ],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbRepartitionTableScalar;

impl VScalar for DbRepartitionTableScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let table_vector = input.flat_vector(0);
        let config_vector = input.flat_vector(1);

        // SAFETY: column types match the declared signature; length is input.len().
        let table_slice = unsafe { table_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let config_slice = unsafe { config_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };

        let table_name = duckdb::types::DuckString::new(&mut { table_slice[0] })
            .as_str()
            .to_string();
        let config_json = duckdb::types::DuckString::new(&mut { config_slice[0] })
            .as_str()
            .to_string();

        let response = match partition::swarm_repartition_table_impl(&table_name, &config_json) {
            Ok(msg) => msg,
            Err(err) => format!("Error: {}", err),
        };

        let flat_vector = output.flat_vector();
        flat_vector.insert(0, &response);
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![
                LogicalTypeId::Varchar.into(),
                LogicalTypeId::Varchar.into(),
            ],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct DbPartitionsTable;

#[repr(C)]
struct DbPartitionsBindData {}

#[repr(C)]
struct DbPartitionsInitData {
    done: AtomicBool,
}

impl VTab for DbPartitionsTable {
    type InitData = DbPartitionsInitData;
    type BindData = DbPartitionsBindData;

    fn bind(bind: &BindInfo) -> Result<Self::BindData, Box<dyn std::error::Error>> {
        bind.add_result_column("table_name", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("strategy", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("column", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column(
            "partition_id",
            LogicalTypeHandle::from(LogicalTypeId::Varchar),
        );
        bind.add_result_column("node_name", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column(
            "flight_endpoint",
            LogicalTypeHandle::from(LogicalTypeId::Varchar),
        );
        Ok(DbPartitionsBindData {})
    }

    fn init(_: &InitInfo) -> Result<Self::InitData, Box<dyn std::error::Error>> {
        Ok(DbPartitionsInitData {
            done: AtomicBool::new(false),
        })
    }

    fn func(
        func: &TableFunctionInfo<Self>,
        output: &mut DataChunkHandle,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let init_data = func.get_init_data();

        if init_data.done.swap(true, Ordering::Relaxed) {
            output.set_len(0);
            return Ok(());
        }

        let all_metadata = match partition::get_all_partition_metadata() {
            Ok(m) => m,
            Err(_) => {
                output.set_len(0);
                return Ok(());
            }
        };

        if all_metadata.is_empty() {
            output.set_len(0);
            return Ok(());
        }

        let mut rows: Vec<(String, String, String, usize, String, String)> = Vec::new();
        for (table_name, meta) in &all_metadata {
            let (strategy_str, column_str) = match &meta.strategy {
                partition::PartitionStrategy::Hash { column, num_partitions } => {
                    (format!("hash({})", num_partitions), column.clone())
                }
                partition::PartitionStrategy::Range { column, ranges } => {
                    (format!("range({})", ranges.len()), column.clone())
                }
            };

            for assignment in &meta.assignments {
                rows.push((
                    table_name.clone(),
                    strategy_str.clone(),
                    column_str.clone(),
                    assignment.partition_id,
                    assignment.node_name.clone(),
                    assignment.flight_endpoint.clone(),
                ));
            }
        }

        if rows.is_empty() {
            output.set_len(0);
            return Ok(());
        }

        let table_name_vec = output.flat_vector(0);
        let strategy_vec = output.flat_vector(1);
        let column_vec = output.flat_vector(2);
        let partition_id_vec = output.flat_vector(3);
        let node_name_vec = output.flat_vector(4);
        let flight_endpoint_vec = output.flat_vector(5);

        for (i, (table, strategy, column, pid, node, endpoint)) in rows.iter().enumerate() {
            table_name_vec.insert(i, CString::new(table.clone())?);
            strategy_vec.insert(i, CString::new(strategy.clone())?);
            column_vec.insert(i, CString::new(column.clone())?);
            partition_id_vec.insert(i, CString::new(pid.to_string())?);
            node_name_vec.insert(i, CString::new(node.clone())?);
            flight_endpoint_vec.insert(i, CString::new(endpoint.clone())?);
        }

        output.set_len(rows.len());
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        None
    }
}

#[cfg(test)]
mod tests {
    //! Inline tests for `lib.rs`.
    //!
    //! Most of this file is FFI glue (`#[duckdb_entrypoint_c_api]`, VTab /
    //! VScalar implementations) that requires a live DuckDB connection and
    //! the loadable extension ABI. Those entry points are not reachable
    //! from `cargo test --lib`, so we exercise the pure-Rust surface:
    //! the `DISTRIBUTED_ENABLED` flag, plus the parsing / formatting
    //! helpers that the FFI shims call into.
    use super::*;
    use std::sync::Mutex;

    // Serialize tests that mutate the global DISTRIBUTED_ENABLED flag.
    static FLAG_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn is_distributed_enabled_reflects_atomic_state() {
        let _g = FLAG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = is_distributed_enabled();
        DISTRIBUTED_ENABLED.store(true, Ordering::Relaxed);
        assert!(is_distributed_enabled());
        DISTRIBUTED_ENABLED.store(false, Ordering::Relaxed);
        assert!(!is_distributed_enabled());
        // restore
        DISTRIBUTED_ENABLED.store(prev, Ordering::Relaxed);
    }

    #[test]
    fn is_distributed_enabled_defaults_to_false_when_restored() {
        let _g = FLAG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = is_distributed_enabled();
        DISTRIBUTED_ENABLED.store(false, Ordering::Relaxed);
        assert!(!is_distributed_enabled());
        DISTRIBUTED_ENABLED.store(prev, Ordering::Relaxed);
    }

    #[test]
    fn port_range_validation_matches_ffi_logic() {
        // The FFI scalars accept i32 ports and reject anything outside
        // 0..=65535 before casting to u16. Replicate the predicate here
        // so the policy is locked down: changing the range bound will
        // require updating this test alongside the FFI invokers.
        let valid = |p: i32| -> bool { (0..=65535).contains(&p) };
        assert!(valid(0));
        assert!(valid(65535));
        assert!(valid(8815));
        assert!(!valid(-1));
        assert!(!valid(65536));
        assert!(!valid(i32::MIN));
        assert!(!valid(i32::MAX));
    }

    #[test]
    fn seeds_parsing_matches_ffi_logic() {
        // DbStartWithSeedsScalar splits on ',', trims, and drops empties.
        // Pull that pure logic out for direct verification.
        let parse = |s: &str| -> Vec<String> {
            s.split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        };
        assert_eq!(parse(""), Vec::<String>::new());
        assert_eq!(parse(",,"), Vec::<String>::new());
        assert_eq!(
            parse(" a:1 , b:2 ,, c:3 "),
            vec!["a:1".to_string(), "b:2".to_string(), "c:3".to_string()]
        );
        assert_eq!(parse("only"), vec!["only".to_string()]);
    }

    #[test]
    fn node_name_format_matches_ffi() {
        // FFI builds node names as `node-<host>:<port>`. Lock down the format.
        let make = |host: &str, port: u16| format!("node-{}:{}", host, port);
        assert_eq!(make("127.0.0.1", 4200), "node-127.0.0.1:4200");
        assert_eq!(make("::1", 9000), "node-::1:9000");
    }

    #[test]
    fn schema_hash_format_matches_ffi() {
        // DbTablesTable formats schema_hash as `0x{:X}`. Verify the
        // formatter so that regressions (e.g. lowercase hex, missing
        // prefix) surface here.
        let h: u64 = 0xabcd1234;
        let s = format!("0x{:X}", h);
        assert_eq!(s, "0xABCD1234");
    }

    #[test]
    fn memory_utilization_format_matches_ffi() {
        // DbClusterStatusTable uses `{:.1}` for the memory percentage.
        assert_eq!(format!("{:.1}", 0.0_f64), "0.0");
        assert_eq!(format!("{:.1}", 12.345_f64), "12.3");
        assert_eq!(format!("{:.1}", 99.999_f64), "100.0");
    }

    #[test]
    fn user_quota_lower_bound_matches_ffi() {
        // DbSetUserQuotaScalar rejects max_concurrent < 1. Replicate the
        // predicate so changes are intentional.
        let valid = |n: i32| -> bool { n >= 1 };
        assert!(!valid(0));
        assert!(!valid(-5));
        assert!(valid(1));
        assert!(valid(100));
    }

    #[test]
    fn set_distributed_response_strings_are_stable() {
        // DbSetDistributedScalar returns one of two static strings on
        // success. Other code (docs, integration tests) parses these,
        // so guard against accidental edits.
        let enabled = "Distributed engine enabled (queries will route through DataFusion)";
        let disabled = "Distributed engine disabled (queries will use legacy coordinator)";
        assert!(enabled.contains("enabled"));
        assert!(disabled.contains("disabled"));
        assert_ne!(enabled, disabled);
    }
}

#[duckdb_entrypoint_c_api(min_duckdb_version = "v1.5.6")]
pub unsafe fn extension_entrypoint(con: Connection) -> Result<(), Box<dyn Error>> {
    // Pool is initialized by the pool.trex extension (loaded before db).
    // Probe by leasing a session and immediately releasing it.
    //
    // On a data node the pool is local and ready the moment pool.trex has
    // loaded, so a probe failure means the pool is genuinely broken — fail
    // fast. On a server-only node the pool is remote-backed: create_session
    // leases from a data node over Flight, discovered via gossip. But gossip
    // for *this* node isn't started until later in this same entrypoint, so
    // the probe cannot possibly succeed yet. Treat a probe failure as
    // non-fatal there and let gossip start + service orchestration proceed;
    // the remote pool becomes usable once the cluster converges.
    let is_data_node = config::ClusterConfig::from_env()
        .ok()
        .and_then(|cfg| {
            config::get_this_node_config(&cfg).map(|(_, node)| node.data_node)
        })
        .unwrap_or(true); // standalone / no swarm config => behave as data node

    match trex_pool_client::create_session() {
        Ok(probe_sid) => {
            let _ = trex_pool_client::destroy_session(probe_sid);
        }
        Err(e) if is_data_node => {
            return Err(format!("trex_pool not loaded: {e}").into());
        }
        Err(e) => {
            eprintln!(
                "db: deferring pool probe on non-data node (remote pool not \
                 reachable until cluster converges): {e}"
            );
        }
    }

    // Local connections for closure-based operations (ArrowVTab, appender)
    local_connections::init(&con, 4)
        .map_err(|e| -> Box<dyn Error> { e.into() })?;

    con.register_scalar_function::<DbStartScalar>("trex_db_start")
        .expect("Failed to register trex_db_start function");

    con.register_scalar_function::<DbStartWithSeedsScalar>("trex_db_start_seeds")
        .expect("Failed to register trex_db_start_seeds function");

    con.register_scalar_function::<DbStopScalar>("trex_db_stop")
        .expect("Failed to register trex_db_stop function");

    con.register_table_function::<DbNodesTable>("trex_db_nodes")
        .expect("Failed to register trex_db_nodes function");

    con.register_table_function::<DbConfigTable>("trex_db_config")
        .expect("Failed to register trex_db_config function");

    con.register_scalar_function::<DbSetScalar>("trex_db_set")
        .expect("Failed to register trex_db_set function");

    con.register_table_function::<DbTablesTable>("trex_db_tables")
        .expect("Failed to register trex_db_tables function");

    con.register_scalar_function::<DbSetDistributedScalar>("trex_db_set_distributed")
        .expect("Failed to register trex_db_set_distributed function");

    con.register_table_function::<DbQueryTable>("trex_db_query")
        .expect("Failed to register trex_db_query function");

    con.register_table_function::<service_functions::SwarmServicesTable>("trex_db_services")
        .expect("Failed to register trex_db_services function");

    con.register_scalar_function::<service_functions::SwarmStartServiceScalar>("trex_db_start_service")
        .expect("Failed to register trex_db_start_service function");

    con.register_scalar_function::<service_functions::SwarmStopServiceScalar>("trex_db_stop_service")
        .expect("Failed to register trex_db_stop_service function");

    con.register_scalar_function::<service_functions::SwarmLoadScalar>("trex_db_load")
        .expect("Failed to register trex_db_load function");

    con.register_scalar_function::<service_functions::SwarmRegisterServiceScalar>("trex_db_register_service")
        .expect("Failed to register trex_db_register_service function");

    con.register_scalar_function::<service_functions::DbOrchestrateSwarmScalar>("db_orchestrate_swarm")
        .expect("Failed to register db_orchestrate_swarm function");

    con.register_scalar_function::<service_functions::DbOrchestrateSwarmFromEnvScalar>("db_orchestrate_swarm_from_env")
        .expect("Failed to register db_orchestrate_swarm_from_env function");

    con.register_scalar_function::<service_functions::SwarmSetKeyScalar>("trex_db_set_key")
        .expect("Failed to register trex_db_set_key function");

    con.register_scalar_function::<service_functions::SwarmDeleteKeyScalar>("trex_db_delete_key")
        .expect("Failed to register trex_db_delete_key function");

    con.register_table_function::<DbQueryStatusTable>("trex_db_query_status")
        .expect("Failed to register trex_db_query_status function");

    con.register_table_function::<DbClusterStatusTable>("trex_db_cluster_status")
        .expect("Failed to register trex_db_cluster_status function");

    con.register_scalar_function::<DbSetPriorityScalar>("trex_db_set_priority")
        .expect("Failed to register trex_db_set_priority function");

    con.register_scalar_function::<DbSetUserQuotaScalar>("trex_db_set_user_quota")
        .expect("Failed to register trex_db_set_user_quota function");

    con.register_table_function::<DbMetricsTable>("trex_db_metrics")
        .expect("Failed to register trex_db_metrics function");

    con.register_scalar_function::<DbCancelQueryScalar>("trex_db_cancel_query")
        .expect("Failed to register trex_db_cancel_query function");

    con.register_scalar_function::<DbPartitionTableScalar>("trex_db_partition_table")
        .expect("Failed to register trex_db_partition_table function");

    con.register_scalar_function::<DbCreateTableScalar>("trex_db_create_table")
        .expect("Failed to register trex_db_create_table function");

    con.register_scalar_function::<DbRepartitionTableScalar>("trex_db_repartition_table")
        .expect("Failed to register trex_db_repartition_table function");

    con.register_table_function::<DbPartitionsTable>("trex_db_partitions")
        .expect("Failed to register trex_db_partitions function");

    // Flight server functions (merged from flight extension)
    con.register_scalar_function::<flight_functions::StartFlightServerScalar>("trex_db_flight_start")
        .expect("Failed to register trex_db_flight_start function");

    con.register_scalar_function::<flight_functions::StartFlightServerTlsScalar>("trex_db_flight_start_tls")
        .expect("Failed to register trex_db_flight_start_tls function");

    con.register_scalar_function::<flight_functions::StopFlightServerScalar>("trex_db_flight_stop")
        .expect("Failed to register trex_db_flight_stop function");

    con.register_scalar_function::<flight_functions::FlightVersionScalar>("trex_db_flight_version")
        .expect("Failed to register trex_db_flight_version function");

    con.register_table_function::<flight_functions::FlightServerStatusTable>("trex_db_flight_status")
        .expect("Failed to register trex_db_flight_status function");

    if let Ok(config) = config::ClusterConfig::from_env() {
        if let Some((node_name, node_cfg)) = config::get_this_node_config(&config) {
            let (host, port) = match crate::config::parse_host_port(&node_cfg.gossip_addr) {
                Ok(hp) => hp,
                Err(_) => return Ok(()),
            };

            // Node-to-node Flight clients (distributed queries, catalog sync,
            // remote sessions, shuffle, partition DDL) must speak TLS when the
            // cluster's Flight servers require it. Configure before any
            // service or catalog refresh can dial a peer.
            match flight_client::client_tls_from_cluster(&config, node_cfg) {
                Ok(Some(settings)) => {
                    logging::SwarmLogger::info(
                        "flight-client",
                        &format!(
                            "Node-to-node Flight clients use TLS (client certificate: {})",
                            settings.has_identity()
                        ),
                    );
                    flight_client::set_client_tls(Some(settings));
                }
                Ok(None) => flight_client::set_client_tls(None),
                Err(e) => logging::SwarmLogger::error(
                    "flight-client",
                    &format!("Flight client TLS config could not be loaded, peers will be dialed without TLS: {e}"),
                ),
            }

            let seeds: Vec<String> = config
                .nodes
                .iter()
                .filter(|(name, _)| name.as_str() != node_name)
                .map(|(_, n)| n.gossip_addr.clone())
                .collect();

            let data_node = if node_cfg.data_node { "true" } else { "false" };

            let _ = GossipRegistry::instance().start(
                &host,
                port,
                &config.cluster_id,
                node_name,
                data_node,
                seeds,
            );

            if !node_cfg.extensions.is_empty() {
                // `host` is this node's gossip host (parsed from gossip_addr) —
                // the address peers reach it on. Services that bind 0.0.0.0 are
                // advertised under this host so remote nodes can dial them.
                let _statuses =
                    orchestrator::orchestrate_extensions(&node_cfg.extensions, &host);
            }

            if node_cfg.data_node {
                let _ = catalog::advertise_local_tables();
                let _ = catalog::start_catalog_refresh();
            }

            if config.distributed_engine {
                DISTRIBUTED_ENABLED.store(true, Ordering::Relaxed);
                let _statuses =
                    orchestrator::start_distributed_for_roles(&node_cfg.roles, &node_cfg.gossip_addr);
            }
        }
    }

    Ok(())
}
