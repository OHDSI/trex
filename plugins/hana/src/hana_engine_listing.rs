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
//!
//! The order is load-bearing: the list callbacks record a report before they return it, and the engine merges a report
//! only after its callback returns. So every report the engine has merged is already in the record when a statement
//! that the engine bound with it is offered for pushdown, and two reports that disagree are seen as ambiguous here
//! before either can decide a binding. Recording after the engine's merge would open a window in which the engine binds
//! a spelling this record has not seen, and the rewriter could resolve the name to another object.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// The engine's name match: ASCII case ignored (`StringUtil::CIEquals`).
fn key(name: &str) -> String {
    name.to_ascii_lowercase()
}

/// The spelling the engine binds a name to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Spelling {
    /// Every report so far gave this spelling first for the name.
    Bound(String),
    /// Two reports gave different first spellings for the name (a case twin was created or dropped between them).
    /// When they ran concurrently, the engine may have merged them in another order than this record did, so which
    /// spelling it binds is not known here; the name stays ambiguous for the life of the record.
    Ambiguous,
}

/// The names reported for one catalog level (schemas, or the tables of one schema), by case-insensitive key.
#[derive(Default)]
struct Listed {
    spelling: HashMap<String, Spelling>,
}

impl Listed {
    /// Merges one report. Within a report the engine keeps the first spelling of a key (it merges a report's names
    /// in order under its lock), so that spelling is the report's; reports that disagree make the key ambiguous.
    fn add_report(&mut self, names: &[String]) {
        let mut first: HashMap<String, &str> = HashMap::new();
        for name in names {
            first.entry(key(name)).or_insert(name);
        }
        for (key, name) in first {
            match self.spelling.get(&key) {
                None => {
                    self.spelling.insert(key, Spelling::Bound(name.to_owned()));
                }
                Some(Spelling::Bound(bound)) if bound != name => {
                    self.spelling.insert(key, Spelling::Ambiguous);
                }
                Some(_) => {}
            }
        }
    }

    fn get(&self, name: &str) -> Option<Spelling> {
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

/// Updates the record of a registration, creating it on its first report.
fn with<T>(alias: &str, generation: u64, f: impl FnOnce(&mut Catalog) -> T) -> T {
    f(records().entry((alias.to_lowercase(), generation)).or_default())
}

/// Reads the record of a registration without creating one: a lookup under a forgotten (or never reported)
/// registration finds nothing and leaves nothing behind.
fn read<T>(alias: &str, generation: u64, f: impl FnOnce(&Catalog) -> Option<T>) -> Option<T> {
    records().get(&(alias.to_lowercase(), generation)).and_then(f)
}

/// The list callback reported `names` as the schemas of the catalog.
pub(crate) fn record_schemas(alias: &str, generation: u64, names: &[String]) {
    with(alias, generation, |catalog| catalog.schemas.add_report(names));
}

/// The list callback reported `names` as the tables of `schema` (as the engine spells it).
pub(crate) fn record_tables(alias: &str, generation: u64, schema: &str, names: &[String]) {
    with(alias, generation, |catalog| {
        catalog.tables.entry(schema.to_owned()).or_default().add_report(names);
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
pub(crate) fn schema(alias: &str, generation: u64, name: &str) -> Option<Spelling> {
    read(alias, generation, |catalog| catalog.schemas.get(name))
}

/// The spelling of the table of `schema` (engine spelling) the engine binds `name` to, if it has been listed.
pub(crate) fn table(alias: &str, generation: u64, schema: &str, name: &str) -> Option<Spelling> {
    read(alias, generation, |catalog| catalog.tables.get(schema).and_then(|tables| tables.get(name)))
}

/// The columns the engine bound `schema.table` (engine spellings) with, if it has bound it.
pub(crate) fn columns(alias: &str, generation: u64, schema: &str, table: &str) -> Option<BoundColumns> {
    read(alias, generation, |catalog| catalog.columns.get(&(schema.to_owned(), table.to_owned())).cloned())
}

#[cfg(test)]
fn has_record(alias: &str, generation: u64) -> bool {
    records().contains_key(&(alias.to_lowercase(), generation))
}

/// Drops the record of a registration, once its attached catalog is gone.
pub(crate) fn forget(alias: &str, generation: u64) {
    records().remove(&(alias.to_lowercase(), generation));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bound(name: &str) -> Option<Spelling> {
        Some(Spelling::Bound(name.to_owned()))
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|name| (*name).to_owned()).collect()
    }

    #[test]
    fn first_spelling_of_a_report_wins() {
        // Twins in one report: the engine keeps the first, every spelling binds to it.
        record_tables("el_first", 1, "CDM", &names(&["PERSON", "person", "bbb"]));
        assert_eq!(table("el_first", 1, "CDM", "person"), bound("PERSON"));
        assert_eq!(table("el_first", 1, "CDM", "Person"), bound("PERSON"));
        assert_eq!(table("el_first", 1, "CDM", "BBB"), bound("bbb"));
        // A later report that agrees changes nothing.
        record_tables("el_first", 1, "CDM", &names(&["PERSON", "person", "bbb", "ccc"]));
        assert_eq!(table("el_first", 1, "CDM", "person"), bound("PERSON"));
        assert_eq!(table("el_first", 1, "CDM", "CCC"), bound("ccc"));
        assert_eq!(table("el_first", 1, "cdm", "person"), None, "schemas by their engine spelling");
        assert_eq!(table("el_first", 2, "CDM", "person"), None, "per generation");
        forget("el_first", 1);
        assert_eq!(table("el_first", 1, "CDM", "person"), None);
    }

    #[test]
    fn reports_that_disagree_make_a_name_ambiguous_for_good() {
        // Two listings around the creation of a twin that sorts first. Run concurrently, the engine may have merged
        // either one first.
        record_tables("el_race", 1, "CDM", &names(&["aaa", "bbb"]));
        record_tables("el_race", 1, "CDM", &names(&["AAA", "aaa", "bbb"]));
        assert_eq!(table("el_race", 1, "CDM", "aaa"), Some(Spelling::Ambiguous));
        assert_eq!(table("el_race", 1, "CDM", "bbb"), bound("bbb"));
        // Even after reports agree again.
        record_tables("el_race", 1, "CDM", &names(&["aaa", "bbb"]));
        assert_eq!(table("el_race", 1, "CDM", "AAA"), Some(Spelling::Ambiguous));
        // Schemas too.
        record_schemas("el_race", 1, &names(&["cdm"]));
        record_schemas("el_race", 1, &names(&["CDM", "cdm"]));
        assert_eq!(schema("el_race", 1, "cdm"), Some(Spelling::Ambiguous));
    }

    #[test]
    fn lookups_do_not_create_records() {
        record_schemas("el_leak", 1, &names(&["CDM"]));
        forget("el_leak", 1);
        // Lookups under the forgotten (or any unknown) generation find nothing and leave nothing behind.
        assert_eq!(schema("el_leak", 1, "cdm"), None);
        assert_eq!(table("el_leak", 1, "CDM", "t"), None);
        assert_eq!(columns("el_leak", 1, "CDM", "T"), None);
        assert_eq!(schema("el_leak", 7, "cdm"), None);
        assert!(!has_record("el_leak", 1));
        assert!(!has_record("el_leak", 7));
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
