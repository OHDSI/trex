//! The HANA systems behind each `ATTACH ... (TYPE hana)`, by database alias, so SQL can name an attached database
//! (`trex_hana_scan_attached('h', ...)`, `trex_hana_catalog_query('h', ...)`) instead of carrying its credentials.
//!
//! Aliases are matched case-insensitively, as the engine matches database names. Every registration gets a fresh,
//! increasing generation, so a re-ATTACH under the same alias is told apart from the one it replaced.
//!
//! The engine runs the storage `attach` callback before it checks the name for a conflict (`DatabaseManager::
//! FinalizeAttach`), so a registration may belong to an ATTACH the engine then rejects. Registrations of an alias
//! therefore stack: the newest is the one looked up, and removing one (its catalog state dropped on DETACH, on
//! OR REPLACE, or on a rejected ATTACH) leaves the others, so a rejected ATTACH falls back to the database still
//! attached under the alias.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

use crate::hana_scan::HanaError;

/// One attached HANA database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AttachedHana {
    /// The connection URL, credentials included. Never put it in an error or a log line.
    pub url: String,
    /// The `SCHEMA` ATTACH option, if given.
    pub default_schema: Option<String>,
    /// The `SCHEMAS` ATTACH option, if given: the only schemas the attached catalog shows.
    pub schemas: Option<Vec<String>>,
    /// Distinct for every registration, increasing.
    pub generation: u64,
}

/// The registrations of each alias, oldest first.
static ATTACHED: OnceLock<Mutex<HashMap<String, Vec<AttachedHana>>>> = OnceLock::new();
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
/// How many registrations [`ATTACHED`] holds, changed under its lock, so [`any_attached`] needs no lock.
static REGISTRATIONS: AtomicUsize = AtomicUsize::new(0);

/// True while any HANA database is registered. Lock-free: the pushdown classifier asks it for every statement.
pub(crate) fn any_attached() -> bool {
    REGISTRATIONS.load(Ordering::Acquire) > 0
}

fn attached() -> std::sync::MutexGuard<'static, HashMap<String, Vec<AttachedHana>>> {
    ATTACHED
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn key(alias: &str) -> String {
    alias.to_lowercase()
}

/// Records that `alias` is attached to the HANA system at `url`. It is what [`lookup`] returns for the alias until it
/// is unregistered or the alias is registered again. Returns the new registration's generation.
pub(crate) fn register(alias: &str, url: &str, default_schema: Option<&str>, schemas: Option<&[String]>) -> u64 {
    let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
    let mut attached = attached();
    attached.entry(key(alias)).or_default().push(AttachedHana {
        url: url.to_owned(),
        default_schema: default_schema.map(str::to_owned),
        schemas: schemas.map(<[String]>::to_vec),
        generation,
    });
    REGISTRATIONS.fetch_add(1, Ordering::Release);
    generation
}

/// The HANA database attached as `alias`, if any: its newest registration.
pub(crate) fn lookup(alias: &str) -> Option<AttachedHana> {
    attached().get(&key(alias)).and_then(|entries| entries.last()).cloned()
}

/// The error for an alias under which no HANA database is attached. Names only the alias.
pub(crate) fn not_attached(alias: &str) -> Box<HanaError> {
    HanaError::new(&format!("No HANA database is attached as \"{alias}\""))
}

/// Like [`lookup`], with [`not_attached`] when nothing is attached under `alias`.
pub(crate) fn resolve(alias: &str) -> Result<AttachedHana, Box<HanaError>> {
    lookup(alias).ok_or_else(|| not_attached(alias))
}

/// Removes the registration of `alias` made with `generation`; every other registration of the alias stays.
pub(crate) fn unregister(alias: &str, generation: u64) {
    let mut attached = attached();
    let key = key(alias);
    if let Some(entries) = attached.get_mut(&key) {
        let before = entries.len();
        entries.retain(|entry| entry.generation != generation);
        REGISTRATIONS.fetch_sub(before - entries.len(), Ordering::Release);
        if entries.is_empty() {
            attached.remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The registry is process-wide and tests run in parallel: every test uses its own aliases.

    #[test]
    fn registrations_are_counted() {
        // Other tests register in parallel, so only "at least ours" is certain.
        let generation = register("reg_counted", "hdbsql://u:p@h:30015/HDB", None, None);
        assert!(any_attached());
        assert!(REGISTRATIONS.load(Ordering::Acquire) >= 1);
        // Removing an unknown generation removes nothing.
        unregister("reg_counted", generation + 1_000_000);
        assert!(lookup("reg_counted").is_some());
        unregister("reg_counted", generation);
        assert!(lookup("reg_counted").is_none());
        // The count equals the entries held (checked under the lock).
        let guard = attached();
        let held: usize = guard.values().map(Vec::len).sum();
        assert_eq!(REGISTRATIONS.load(Ordering::Acquire), held);
        drop(guard);
    }

    #[test]
    fn register_then_lookup() {
        register("Reg_Lookup", "hdbsql://u:secret@h:30015/HDB", Some("CDM"), None);
        let found = lookup("reg_lookup").expect("registered alias");
        assert_eq!(found.url, "hdbsql://u:secret@h:30015/HDB");
        assert_eq!(found.default_schema.as_deref(), Some("CDM"));
        assert_eq!(lookup("REG_LOOKUP"), Some(found));
        register("reg_lookup_no_schema", "hdbsql://u:p@h:30015/HDB", None, None);
        assert_eq!(lookup("reg_lookup_no_schema").unwrap().default_schema, None);
        assert_eq!(lookup("reg_lookup_other"), None);
    }

    #[test]
    fn reattach_replaces_url_and_bumps_generation() {
        register("reattach", "hdbsql://u:p@old:30015/HDB", Some("A"), None);
        let first = lookup("reattach").unwrap();
        register("REATTACH", "hdbsql://u:p@new:30015/HDB", None, None);
        let second = lookup("reattach").unwrap();
        assert_eq!(second.url, "hdbsql://u:p@new:30015/HDB");
        assert_eq!(second.default_schema, None);
        assert!(second.generation > first.generation);
    }

    #[test]
    fn unregister_removes_only_its_own_generation() {
        let old = register("unreg", "hdbsql://u:p@old:30015/HDB", None, None);
        let new = register("unreg", "hdbsql://u:p@new:30015/HDB", None, None);
        // The replaced registration's catalog going away leaves the new one in place.
        unregister("unreg", old);
        assert_eq!(lookup("unreg").unwrap().generation, new);
        unregister("UNREG", new);
        assert_eq!(lookup("unreg"), None);
    }

    #[test]
    fn rejected_attach_keeps_the_live_registration() {
        // ATTACH ... AS dup (A) succeeds; a second ATTACH ... AS dup (B, no OR REPLACE) runs the storage callback,
        // then the engine rejects the name and drops B's catalog state.
        let a = register("dup", "hdbsql://u:p@a:30015/HDB", Some("A"), None);
        let b = register("dup", "hdbsql://u:p@b:30015/HDB", None, None);
        assert!(b > a);
        unregister("dup", b);
        let live = lookup("dup").expect("A is still attached");
        assert_eq!(live.url, "hdbsql://u:p@a:30015/HDB");
        assert_eq!(live.generation, a);
        unregister("dup", a);
        assert_eq!(lookup("dup"), None);
    }

    #[test]
    fn unknown_alias_errors_without_url_in_message() {
        let generation = register("known_alias", "hdbsql://SYSTEM:TopSecret1@hana.example:30015/HDB", None, None);
        let message = resolve("unknown_alias").unwrap_err().to_string();
        assert!(message.contains("No HANA database is attached as \"unknown_alias\""), "{message}");
        // Neither the URL, the password nor the host of any attached database leaks into the error.
        for secret in ["hdbsql://", "TopSecret1", "hana.example", "SYSTEM"] {
            assert!(!message.contains(secret), "{message}");
        }
        // Nor once the alias is detached.
        unregister("known_alias", generation);
        let message = resolve("known_alias").unwrap_err().to_string();
        assert!(!message.contains("TopSecret1") && !message.contains("hdbsql://"), "{message}");
    }
}
