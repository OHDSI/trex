use std::sync::{Mutex, MutexGuard};

use trex_pool_client::arrow_array::cast::AsArray;
use trex_pool_client::arrow_array::{Array, Int32Array, Int64Array, RecordBatch, UInt64Array};

/// Serialises DDL and metadata writes of all pipelines, so that two pipelines
/// starting together do not run into catalog write conflicts.
static CATALOG_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn catalog_lock() -> MutexGuard<'static, ()> {
    CATALOG_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub(crate) fn quote_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// A leased pool session, returned to the pool on drop.
pub(crate) struct Session(u64);

impl Session {
    pub(crate) fn open() -> Result<Self, String> {
        trex_pool_client::create_session().map(Self)
    }

    pub(crate) fn execute(&self, sql: &str) -> Result<Vec<RecordBatch>, String> {
        trex_pool_client::session_execute(self.0, sql).map(|(_, batches)| batches)
    }

    /// Rows of a query whose columns are all VARCHAR.
    pub(crate) fn query(&self, sql: &str) -> Result<Vec<Vec<Option<String>>>, String> {
        let mut rows = Vec::new();
        for batch in self.execute(sql)? {
            let columns: Vec<_> = batch
                .columns()
                .iter()
                .map(|c| c.as_string::<i32>())
                .collect();
            for i in 0..batch.num_rows() {
                rows.push(
                    columns
                        .iter()
                        .map(|c| (!c.is_null(i)).then(|| c.value(i).to_string()))
                        .collect(),
                );
            }
        }
        Ok(rows)
    }

    pub(crate) fn transaction<T>(
        &self,
        body: impl FnOnce(&Self) -> Result<T, String>,
    ) -> Result<T, String> {
        self.execute("BEGIN")?;
        match body(self).and_then(|value| self.execute("COMMIT").map(|_| value)) {
            Ok(value) => Ok(value),
            Err(e) => {
                let _ = self.execute("ROLLBACK");
                Err(e)
            }
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = trex_pool_client::destroy_session(self.0);
    }
}

/// Extract all values from a named VARCHAR column across Arrow RecordBatches.
pub(crate) fn extract_string_column(batches: &[RecordBatch], column: &str) -> Vec<String> {
    let mut result = Vec::new();
    for batch in batches {
        if let Some(col_idx) = batch.schema().index_of(column).ok() {
            let array = batch.column(col_idx).as_string::<i32>();
            for i in 0..array.len() {
                if !array.is_null(i) {
                    result.push(array.value(i).to_string());
                }
            }
        }
    }
    result
}

/// Extract a single i64 scalar from the first column of the first row.
pub(crate) fn extract_i64_scalar(batches: &[RecordBatch]) -> Option<i64> {
    let batch = batches.first()?;
    if batch.num_rows() == 0 || batch.num_columns() == 0 {
        return None;
    }
    let col = batch.column(0);
    // Try common integer/count types
    if let Some(arr) = col.as_any().downcast_ref::<Int64Array>() {
        return Some(arr.value(0));
    }
    if let Some(arr) = col.as_any().downcast_ref::<Int32Array>() {
        return Some(arr.value(0) as i64);
    }
    if let Some(arr) = col.as_any().downcast_ref::<UInt64Array>() {
        return Some(arr.value(0) as i64);
    }
    None
}
