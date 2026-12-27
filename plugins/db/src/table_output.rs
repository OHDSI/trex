//! Row cursors for table functions. An output chunk holds at most one vector
//! of rows, so larger results are handed out over several calls.

use std::sync::Mutex;

use arrow::array::{Array, RecordBatch};
use arrow::util::display::array_value_to_string;
use duckdb::core::{DataChunkHandle, Inserter};

type BoxError = Box<dyn std::error::Error>;

pub fn vector_size() -> usize {
    // SAFETY: takes no arguments and returns a constant of the loaded engine.
    unsafe { libduckdb_sys::duckdb_vector_size() as usize }
}

/// Hands out batches in slices of at most `max` rows, skipping empty ones.
#[derive(Default)]
pub struct BatchCursor {
    batches: Vec<RecordBatch>,
    batch: usize,
    row: usize,
}

impl BatchCursor {
    pub fn new(batches: Vec<RecordBatch>) -> Self {
        Self { batches, batch: 0, row: 0 }
    }

    pub fn next_slice(&mut self, max: usize) -> Option<RecordBatch> {
        while let Some(batch) = self.batches.get(self.batch) {
            let remaining = batch.num_rows() - self.row;
            if remaining == 0 {
                self.batch += 1;
                self.row = 0;
                continue;
            }
            let len = remaining.min(max);
            let slice = batch.slice(self.row, len);
            self.row += len;
            return Some(slice);
        }
        None
    }
}

/// Write `batch` as text columns, keeping NULLs.
pub fn write_batch(batch: &RecordBatch, output: &mut DataChunkHandle) -> Result<(), BoxError> {
    for (col, array) in batch.columns().iter().enumerate() {
        let mut vector = output.flat_vector(col);
        for row in 0..batch.num_rows() {
            if array.is_null(row) {
                vector.set_null(row);
            } else {
                vector.insert(row, array_value_to_string(array, row)?.as_str());
            }
        }
    }
    output.set_len(batch.num_rows());
    Ok(())
}

/// Text rows of a table function, loaded on the first call.
#[derive(Default)]
pub struct RowCursor {
    rows: Mutex<Option<std::vec::IntoIter<Vec<String>>>>,
}

impl RowCursor {
    fn next_rows(&self, max: usize, load: impl FnOnce() -> Vec<Vec<String>>) -> Vec<Vec<String>> {
        let mut rows = self.rows.lock().unwrap_or_else(|e| e.into_inner());
        rows.get_or_insert_with(|| load().into_iter()).take(max).collect()
    }

    /// Emit the next chunk; an empty one ends the scan.
    pub fn emit(
        &self,
        output: &mut DataChunkHandle,
        load: impl FnOnce() -> Vec<Vec<String>>,
    ) -> Result<(), BoxError> {
        let rows = self.next_rows(vector_size(), load);
        for (i, row) in rows.iter().enumerate() {
            for (col, value) in row.iter().enumerate() {
                output.flat_vector(col).insert(i, value.as_str());
            }
        }
        output.set_len(rows.len());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::array::Int64Array;
    use arrow::datatypes::{DataType, Field, Schema};
    use std::sync::Arc;

    fn batch(range: std::ops::Range<i64>) -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![Field::new("x", DataType::Int64, true)]));
        RecordBatch::try_new(schema, vec![Arc::new(Int64Array::from_iter_values(range))]).unwrap()
    }

    #[test]
    fn batch_cursor_never_exceeds_the_vector_size() {
        for total in [0i64, 1, 2048, 2049, 10_000] {
            for batches in [
                vec![batch(0..total)],
                vec![batch(0..0), batch(0..total / 3), batch(0..0), batch(total / 3..total)],
            ] {
                let mut cursor = BatchCursor::new(batches);
                let mut seen = Vec::new();
                while let Some(slice) = cursor.next_slice(2048) {
                    assert!((1..=2048).contains(&slice.num_rows()));
                    let col = slice.column(0).as_any().downcast_ref::<Int64Array>().unwrap();
                    seen.extend(col.values().iter().copied());
                }
                assert_eq!(seen, (0..total).collect::<Vec<_>>());
            }
        }
    }

    #[test]
    fn row_cursor_loads_once_and_splits_rows() {
        let cursor = RowCursor::default();
        let load = || (0..5000).map(|i| vec![i.to_string()]).collect();
        assert_eq!(cursor.next_rows(2048, load).len(), 2048);
        assert_eq!(cursor.next_rows(2048, || panic!("loaded twice")).len(), 2048);
        assert_eq!(cursor.next_rows(2048, || panic!("loaded twice")).len(), 904);
        assert!(cursor.next_rows(2048, || panic!("loaded twice")).is_empty());
    }
}
