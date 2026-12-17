//! The HANA systems behind each `ATTACH ... (TYPE hana)`, by database alias, so SQL can name an attached database
//! (`trex_hana_scan_attached('h', ...)`, `trex_hana_catalog_query('h', ...)`) instead of carrying its credentials.
//!
//! Aliases are matched case-insensitively, as the engine matches database names. Every registration gets a fresh
//! generation, so a re-ATTACH under the same alias is told apart from the one it replaced, and the catalog state of a
//! detached database unregisters only its own entry.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use crate::hana_scan::HanaError;

/// One attached HANA database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AttachedHana {
    /// The connection URL, credentials included. Never put it in an error or a log line.
    pub url: String,
    /// The `SCHEMA` ATTACH option, if given.
    pub default_schema: Option<String>,
    /// Distinct for every registration, increasing.
    pub generation: u64,
}

static ATTACHED: OnceLock<Mutex<HashMap<String, AttachedHana>>> = OnceLock::new();
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

fn attached() -> std::sync::MutexGuard<'static, HashMap<String, AttachedHana>> {
    ATTACHED
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn key(alias: &str) -> String {
    alias.to_lowercase()
}

/// Records that `alias` is attached to the HANA system at `url`, replacing an earlier registration of the alias.
/// Returns the new registration's generation.
pub(crate) fn register(alias: &str, url: &str, default_schema: Option<&str>) -> u64 {
    let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
    attached().insert(
        key(alias),
        AttachedHana { url: url.to_owned(), default_schema: default_schema.map(str::to_owned), generation },
    );
    generation
}

/// The HANA database attached as `alias`, if any.
pub(crate) fn lookup(alias: &str) -> Option<AttachedHana> {
    attached().get(&key(alias)).cloned()
}

/// Like [`lookup`], with an error naming only the alias when nothing is attached under it.
pub(crate) fn resolve(alias: &str) -> Result<AttachedHana, Box<HanaError>> {
    lookup(alias).ok_or_else(|| HanaError::new(&format!("No HANA database is attached as \"{alias}\"")))
}

/// Removes the registration of `alias` made with `generation`; a later registration of the alias stays.
pub(crate) fn unregister(alias: &str, generation: u64) {
    let mut attached = attached();
    if attached.get(&key(alias)).is_some_and(|entry| entry.generation == generation) {
        attached.remove(&key(alias));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The registry is process-wide and tests run in parallel: every test uses its own aliases.

    #[test]
    fn register_then_lookup() {
        register("Reg_Lookup", "hdbsql://u:secret@h:30015/HDB", Some("CDM"));
        let found = lookup("reg_lookup").expect("registered alias");
        assert_eq!(found.url, "hdbsql://u:secret@h:30015/HDB");
        assert_eq!(found.default_schema.as_deref(), Some("CDM"));
        assert_eq!(lookup("REG_LOOKUP"), Some(found));
        register("reg_lookup_no_schema", "hdbsql://u:p@h:30015/HDB", None);
        assert_eq!(lookup("reg_lookup_no_schema").unwrap().default_schema, None);
        assert_eq!(lookup("reg_lookup_other"), None);
    }

    #[test]
    fn reattach_replaces_url_and_bumps_generation() {
        register("reattach", "hdbsql://u:p@old:30015/HDB", Some("A"));
        let first = lookup("reattach").unwrap();
        register("REATTACH", "hdbsql://u:p@new:30015/HDB", None);
        let second = lookup("reattach").unwrap();
        assert_eq!(second.url, "hdbsql://u:p@new:30015/HDB");
        assert_eq!(second.default_schema, None);
        assert!(second.generation > first.generation);
    }

    #[test]
    fn unregister_removes_only_its_own_generation() {
        let old = register("unreg", "hdbsql://u:p@old:30015/HDB", None);
        let new = register("unreg", "hdbsql://u:p@new:30015/HDB", None);
        // The replaced registration's catalog going away leaves the new one in place.
        unregister("unreg", old);
        assert_eq!(lookup("unreg").unwrap().generation, new);
        unregister("UNREG", new);
        assert_eq!(lookup("unreg"), None);
    }

    #[test]
    fn unknown_alias_errors_without_url_in_message() {
        let generation = register("known_alias", "hdbsql://SYSTEM:TopSecret1@hana.example:30015/HDB", None);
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
