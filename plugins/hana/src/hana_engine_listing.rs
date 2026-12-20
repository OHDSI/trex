//! What the engine knows of each attached HANA catalog: the schemas and tables the catalog's list callbacks reported
//! to it, and the columns its bind callback declared, recorded as the callbacks return them.
//!
//! The engine keeps every name a list callback reports, for the life of the attached database: a later listing (it
//! lists a schema again only when a lookup misses) adds the names it has not seen, ignoring case, and never removes
//! one. Every spelling of a name, quoted or not, binds to the spelling reported first, and a bound table keeps the
//! columns its bind declared. (libtrexsql `capi_v2_storage_extension.cpp`: `ListSchemas`, `ListTables`, `listed`,
//! `FindListed`, the `tables` cache.) This record applies the same rule to the same reports, so the pushdown
//! rewriter resolves a name to exactly the HANA object the engine reads, whatever HANA has gained or lost since.
//!
//! Records are kept per attach registration (alias and generation) and dropped with the attached catalog.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// The engine's name match: ASCII case ignored (`StringUtil::CIEquals`).
fn key(name: &str) -> String {
    name.to_ascii_lowercase()
}

/// Names in the order first reported, each once ignoring case.
#[derive(Default)]
struct Listed {
    spelling: HashMap<String, String>,
}

impl Listed {
    fn add(&mut self, name: &str) {
        self.spelling.entry(key(name)).or_insert_with(|| name.to_owned());
    }

    fn get(&self, name: &str) -> Option<String> {
        self.spelling.get(&key(name)).cloned()
    }
}

/// The columns a bind declared, or `Conflicting` when two binds of the table declared different ones (the engine
/// keeps one of them, which one is not known here).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum BoundColumns {
    Declared(Vec<String>),
    Conflicting,
}

#[derive(Default)]
struct Catalog {
    schemas: Listed,
    /// By the schema's engine spelling.
    tables: HashMap<String, Listed>,
    /// By the schema's and the table's engine spelling.
    columns: HashMap<(String, String), BoundColumns>,
}

type Records = HashMap<(String, u64), Catalog>;

static RECORDS: OnceLock<Mutex<Records>> = OnceLock::new();

fn records() -> std::sync::MutexGuard<'static, Records> {
    RECORDS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

fn with<T>(alias: &str, generation: u64, f: impl FnOnce(&mut Catalog) -> T) -> T {
    f(records().entry((alias.to_lowercase(), generation)).or_default())
}

/// The list callback reported `names` as the schemas of the catalog.
pub(crate) fn record_schemas(alias: &str, generation: u64, names: &[String]) {
    with(alias, generation, |catalog| names.iter().for_each(|name| catalog.schemas.add(name)));
}

/// The list callback reported `names` as the tables of `schema` (as the engine spells it).
pub(crate) fn record_tables(alias: &str, generation: u64, schema: &str, names: &[String]) {
    with(alias, generation, |catalog| {
        let tables = catalog.tables.entry(schema.to_owned()).or_default();
        names.iter().for_each(|name| tables.add(name));
    });
}

/// The bind callback declared `columns` for `schema.table` (as the engine spells them); empty when it declared none
/// and left the columns to the scan.
pub(crate) fn record_columns(alias: &str, generation: u64, schema: &str, table: &str, columns: Vec<String>) {
    with(alias, generation, |catalog| {
        let entry = catalog.columns.entry((schema.to_owned(), table.to_owned()));
        let declared = BoundColumns::Declared(columns);
        match entry {
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(declared);
            }
            std::collections::hash_map::Entry::Occupied(mut slot) => {
                if *slot.get() != declared {
                    slot.insert(BoundColumns::Conflicting);
                }
            }
        }
    });
}

/// The spelling of the schema the engine binds `name` to, if it has been listed.
pub(crate) fn schema(alias: &str, generation: u64, name: &str) -> Option<String> {
    with(alias, generation, |catalog| catalog.schemas.get(name))
}

/// The spelling of the table of `schema` (engine spelling) the engine binds `name` to, if it has been listed.
pub(crate) fn table(alias: &str, generation: u64, schema: &str, name: &str) -> Option<String> {
    with(alias, generation, |catalog| catalog.tables.get(schema).and_then(|tables| tables.get(name)))
}

/// The columns the engine bound `schema.table` (engine spellings) with, if it has bound it.
pub(crate) fn columns(alias: &str, generation: u64, schema: &str, table: &str) -> Option<BoundColumns> {
    with(alias, generation, |catalog| catalog.columns.get(&(schema.to_owned(), table.to_owned())).cloned())
}

/// Drops the record of a registration, once its attached catalog is gone.
pub(crate) fn forget(alias: &str, generation: u64) {
    records().remove(&(alias.to_lowercase(), generation));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_reported_spelling_wins_and_is_never_replaced() {
        record_tables("el_first", 1, "CDM", &["aaa".to_owned()]);
        // A later listing (after a miss) reports a twin first: the engine keeps the spelling it already has.
        record_tables("el_first", 1, "CDM", &["AAA".to_owned(), "aaa".to_owned(), "bbb".to_owned()]);
        assert_eq!(table("el_first", 1, "CDM", "AAA").as_deref(), Some("aaa"));
        assert_eq!(table("el_first", 1, "CDM", "Aaa").as_deref(), Some("aaa"));
        assert_eq!(table("el_first", 1, "CDM", "BBB").as_deref(), Some("bbb"));
        assert_eq!(table("el_first", 1, "cdm", "aaa"), None, "schemas by their engine spelling");
        assert_eq!(table("el_first", 2, "CDM", "aaa"), None, "per generation");
        record_schemas("el_first", 1, &["cdm".to_owned(), "CDM".to_owned()]);
        assert_eq!(schema("el_first", 1, "CDM").as_deref(), Some("cdm"));
        forget("el_first", 1);
        assert_eq!(table("el_first", 1, "CDM", "aaa"), None);
    }

    #[test]
    fn differing_binds_conflict() {
        record_columns("el_cols", 1, "CDM", "T", vec!["A".to_owned()]);
        record_columns("el_cols", 1, "CDM", "T", vec!["A".to_owned()]);
        assert_eq!(columns("el_cols", 1, "CDM", "T"), Some(BoundColumns::Declared(vec!["A".to_owned()])));
        record_columns("el_cols", 1, "CDM", "T", vec!["A".to_owned(), "B".to_owned()]);
        assert_eq!(columns("el_cols", 1, "CDM", "T"), Some(BoundColumns::Conflicting));
        assert_eq!(columns("el_cols", 1, "CDM", "U"), None);
    }
}
