extern crate duckdb;
extern crate duckdb_loadable_macros;
extern crate libduckdb_sys;

mod pgwire_server;
mod server_registry;

// Re-exports for integration tests in `tests/*.rs`. No `#[cfg(test)]` guard:
// the integration test crate compiles the library without `--cfg test`, so a
// gated re-export would be invisible to it.
pub use pgwire_server::{start_pgwire_server_capi, stop_pgwire_server};
pub use server_registry::{ServerHandle, ServerRegistry};

use duckdb::{
    core::{DataChunkHandle, Inserter, LogicalTypeHandle, LogicalTypeId},
    vtab::{BindInfo, InitInfo, TableFunctionInfo, VTab, arrow::WritableVector},
    vscalar::{VScalar, ScalarFunctionSignature},
    Connection, Result,
};
use duckdb_loadable_macros::duckdb_entrypoint_c_api;
use libduckdb_sys as ffi;
use std::{
    error::Error,
    ffi::CString,
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, OnceLock as OnceCell},
};

static DESCRIBE_CONNECTIONS: OnceCell<Vec<Arc<Mutex<Connection>>>> = OnceCell::new();

const DESCRIBE_POOL_SIZE: usize = 4;

fn store_shared_connection(connection: &Connection) -> Result<(), Box<dyn Error>> {
    // Create one describe connection per worker so each pgwire session gets its
    // own connection for DESCRIBE operations, preventing USE DATABASE state from
    // leaking between sessions that share the same worker_id.
    let mut describe_conns = Vec::with_capacity(DESCRIBE_POOL_SIZE);
    for i in 0..DESCRIBE_POOL_SIZE {
        let cloned = connection
            .try_clone()
            .map_err(|e| format!("describe connection clone {i}: {e}"))?;
        describe_conns.push(Arc::new(Mutex::new(cloned)));
    }

    DESCRIBE_CONNECTIONS
        .set(describe_conns)
        .map_err(|_| "describe connections already stored")?;

    Ok(())
}

/// Returns the describe connection for the given worker_id, ensuring USE DATABASE
/// state is isolated per worker (and thus per pgwire session).
pub fn get_describe_connection(worker_id: usize) -> Option<Arc<Mutex<Connection>>> {
    DESCRIBE_CONNECTIONS.get().and_then(|conns| {
        conns.get(worker_id % conns.len()).cloned()
    })
}

struct PgwireVersionScalar;

impl VScalar for PgwireVersionScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if input.len() > 0 {
            let flat_vector = output.flat_vector();
            flat_vector.insert(0, "pgwire extension v0.1.0");
        }
        Ok(())
    }

    fn signatures() -> Vec<ScalarFunctionSignature> {
        vec![ScalarFunctionSignature::exact(
            vec![],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

/// Start a server for `trex_pgwire_start`. A failed start is returned as Err so
/// it surfaces as a SQL error: callers such as the swarm orchestrator decide
/// success by whether the statement errored, so an "Error: ..." result row
/// would be mistaken for a running server.
fn start_server_for_sql(
    host: String,
    port: u16,
    password: &str,
    db_credentials: String,
) -> Result<String, Box<dyn std::error::Error>> {
    pgwire_server::start_pgwire_server_capi(host, port, Some(password), db_credentials)
        .map_err(|e| e.into())
}

struct StartPgWireServerScalar;

impl VScalar for StartPgWireServerScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let host_vector = input.flat_vector(0);
        let port_vector = input.flat_vector(1);
        let password_vector = input.flat_vector(2);
        let db_credentials_vector = input.flat_vector(3);

        // SAFETY: column types match the declared signature; length is input.len().
        let host_slice = unsafe { host_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let port_slice = unsafe { port_vector.as_slice_with_len::<i32>(input.len()) };
        let password_slice = unsafe { password_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let db_credentials_slice = unsafe { db_credentials_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };

        if input.len() == 0 {
            return Err("No input provided".into());
        }

        let host = duckdb::types::DuckString::new(&mut { host_slice[0] }).as_str().to_string();
        let port = port_slice[0] as u16;
        let password = duckdb::types::DuckString::new(&mut { password_slice[0] }).as_str().to_string();
        let db_credentials = duckdb::types::DuckString::new(&mut { db_credentials_slice[0] }).as_str().to_string();

        let response = start_server_for_sql(host, port, &password, db_credentials)?;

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

struct StopPgWireServerScalar;

impl VScalar for StopPgWireServerScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let host_vector = input.flat_vector(0);
        let port_vector = input.flat_vector(1);
        
        // SAFETY: column types match the declared signature; length is input.len().
        let host_slice = unsafe { host_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        let port_slice = unsafe { port_vector.as_slice_with_len::<i32>(input.len()) };
        
        if input.len() == 0 {
            return Err("No input provided".into());
        }
        
        let host = duckdb::types::DuckString::new(&mut { host_slice[0] }).as_str().to_string();
        let port = port_slice[0] as u16;
        
        let response = match pgwire_server::stop_pgwire_server(&host, port) {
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
                LogicalTypeId::Integer.into(),
            ],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct UpdateDbCredentialsScalar;

impl VScalar for UpdateDbCredentialsScalar {
    type State = ();

    fn invoke(
        _state: &Self::State,
        input: &mut DataChunkHandle,
        output: &mut dyn WritableVector,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let credentials_vector = input.flat_vector(0);
        
        // SAFETY: column types match the declared signature; length is input.len().
        let credentials_slice = unsafe { credentials_vector.as_slice_with_len::<libduckdb_sys::duckdb_string_t>(input.len()) };
        
        if input.len() == 0 {
            return Err("No input provided".into());
        }
        
        let new_credentials = duckdb::types::DuckString::new(&mut { credentials_slice[0] }).as_str().to_string();
        
        let response = match server_registry::ServerRegistry::instance().update_db_credentials("", 0, new_credentials) {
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
            ],
            LogicalTypeId::Varchar.into(),
        )]
    }
}

struct PgWireServerStatusTable;

#[repr(C)]
struct PgWireServerStatusBindData {}

#[repr(C)]
struct PgWireServerStatusInitData {
    done: AtomicBool,
}

impl VTab for PgWireServerStatusTable {
    type InitData = PgWireServerStatusInitData;
    type BindData = PgWireServerStatusBindData;

    fn bind(bind: &BindInfo) -> Result<Self::BindData, Box<dyn std::error::Error>> {
        bind.add_result_column("hostname", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("port", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("uptime_seconds", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        bind.add_result_column("has_credentials", LogicalTypeHandle::from(LogicalTypeId::Varchar));
        Ok(PgWireServerStatusBindData {})
    }

    fn init(_: &InitInfo) -> Result<Self::InitData, Box<dyn std::error::Error>> {
        Ok(PgWireServerStatusInitData {
            done: AtomicBool::new(false),
        })
    }

    fn func(func: &TableFunctionInfo<Self>, output: &mut DataChunkHandle) -> Result<(), Box<dyn std::error::Error>> {
        let init_data = func.get_init_data();
        
        if init_data.done.swap(true, Ordering::Relaxed) {
            output.set_len(0);
            return Ok(());
        }

        let servers_info = server_registry::ServerRegistry::instance().get_servers_info();
        
        if servers_info.is_empty() {
            output.set_len(0);
            return Ok(());
        }

        let chunk_size = servers_info.len();
        let hostname_vector = output.flat_vector(0);
        let port_vector = output.flat_vector(1);
        let uptime_vector = output.flat_vector(2);
        let credentials_vector = output.flat_vector(3);

        for (i, (hostname, port, uptime_secs, has_credentials)) in servers_info.iter().enumerate() {
            let hostname_cstring = CString::new(hostname.clone())?;
            hostname_vector.insert(i, hostname_cstring);
            
            let port_cstring = CString::new(port.to_string())?;
            port_vector.insert(i, port_cstring);
            
            let uptime_cstring = CString::new(uptime_secs.to_string())?;
            uptime_vector.insert(i, uptime_cstring);
            
            let credentials_cstring = CString::new(has_credentials.to_string())?;
            credentials_vector.insert(i, credentials_cstring);
        }

        output.set_len(chunk_size);
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        None
    }
}

#[duckdb_entrypoint_c_api(min_duckdb_version = "v1.5.6")]
pub unsafe fn extension_entrypoint(con: Connection) -> Result<(), Box<dyn Error>> {
    store_shared_connection(&con)?;

    con.register_scalar_function::<PgwireVersionScalar>("trex_pgwire_version")
        .expect("Failed to register trex_pgwire_version scalar function");

    con.register_scalar_function::<StartPgWireServerScalar>("trex_pgwire_start")
        .expect("Failed to register trex_pgwire_start function");
    // Deprecated alias for external consumers
    con.register_scalar_function::<StartPgWireServerScalar>("start_pgwire_server")
        .expect("Failed to register start_pgwire_server alias");

    con.register_scalar_function::<StopPgWireServerScalar>("trex_pgwire_stop")
        .expect("Failed to register trex_pgwire_stop function");

    con.register_scalar_function::<UpdateDbCredentialsScalar>("trex_pgwire_set_credentials")
        .expect("Failed to register trex_pgwire_set_credentials function");
    // Deprecated alias for external consumers
    con.register_scalar_function::<UpdateDbCredentialsScalar>("update_db_credentials")
        .expect("Failed to register update_db_credentials alias");

    con.register_table_function::<PgWireServerStatusTable>("trex_pgwire_status")
        .expect("Failed to register trex_pgwire_status function");

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
    }

    /// A refused start must reach DuckDB as an Err (i.e. a SQL error) rather
    /// than an "Error: ..." result row: the swarm orchestrator only treats a
    /// failing statement as a failed start, so a result-string refusal made
    /// the node report pgwire as started while nothing was listening.
    #[test]
    fn refused_start_is_an_error_not_a_result_string() {
        if std::env::var(pgwire_server::PGWIRE_PASSWORD_ENV).map_or(false, |v| !v.is_empty()) {
            return; // env fallback would supply a password
        }
        let no_password = String::new();
        let err = start_server_for_sql("127.0.0.1".to_string(), free_port(), &no_password, String::new())
            .expect_err("start without a password must fail");
        assert!(err.to_string().contains("without a password"), "got: {err}");
    }

    #[test]
    fn occupied_port_is_a_start_error() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let password = format!("test-{}-{port}", std::process::id());
        let err = start_server_for_sql("127.0.0.1".to_string(), port, &password, String::new())
            .expect_err("the listening port is already occupied");
        assert!(err.to_string().contains("Failed to start pgwire"), "got: {err}");
    }

    #[test]
    fn successful_start_returns_status_message() {
        let port = free_port();
        // Generated per run: a literal here reads as a hard-coded credential.
        let password = format!("test-{}-{port}", std::process::id());
        let msg = start_server_for_sql("127.0.0.1".to_string(), port, &password, String::new())
            .expect("start with a password");
        assert!(msg.starts_with("Started pgwire server"), "got: {msg}");
        let _ = stop_pgwire_server("127.0.0.1", port);
    }
}