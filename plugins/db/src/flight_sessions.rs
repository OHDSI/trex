//! Per-client session registry for the Flight server. Maps a client-supplied
//! token to a leased pool session id so DuckDB session state (USE, SET, temp
//! tables, prepared statements) survives across Flight requests.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Message for a request on an expired session. The pgwire extension matches
/// on "session expired" to end the client's connection.
pub const SESSION_EXPIRED: &str =
    "session expired after being idle; its state is gone, start a new session";

/// How many expired tokens are remembered, oldest forgotten first.
const MAX_EXPIRED: usize = 10_000;

pub struct SessionRegistry {
    inner: Mutex<HashMap<String, Entry>>,
    /// Tokens of swept sessions, so a client that comes back is told its
    /// session state is gone instead of silently getting a new session.
    expired: Mutex<VecDeque<String>>,
}

struct Entry {
    pool_session_id: u64,
    last_touched: Instant,
    /// Requests running on the session; it cannot be idle meanwhile.
    in_use: usize,
}

impl Entry {
    fn new(pool_session_id: u64) -> Self {
        Self { pool_session_id, last_touched: Instant::now(), in_use: 0 }
    }
}

const MIN_SWEEP: Duration = Duration::from_secs(1);
const MAX_SWEEP: Duration = Duration::from_secs(30);

/// Idle lifetime of a session, from `TREX_FLIGHT_SESSION_TTL_SECS`.
pub fn session_ttl() -> Duration {
    Duration::from_secs(
        std::env::var("TREX_FLIGHT_SESSION_TTL_SECS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(900),
    )
}

/// Keeps a session from being swept while a request runs on it, and restarts
/// its idle time when dropped.
pub struct InUse<'a> {
    registry: &'a SessionRegistry,
    token: String,
    pub pool_session_id: u64,
}

impl Drop for InUse<'_> {
    fn drop(&mut self) {
        let mut map = self.registry.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.get_mut(&self.token) {
            // The token may have been destroyed and created again meanwhile.
            if entry.pool_session_id == self.pool_session_id {
                entry.in_use = entry.in_use.saturating_sub(1);
                entry.last_touched = Instant::now();
            }
        }
    }
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self { inner: Mutex::new(HashMap::new()), expired: Mutex::new(VecDeque::new()) }
    }

    /// Returns Some(pool_session_id) if a session for this token exists.
    pub fn resolve(&self, token: &str) -> Option<u64> {
        let mut map = self.inner.lock().expect("session registry poisoned");
        if let Some(entry) = map.get_mut(token) {
            entry.last_touched = Instant::now();
            Some(entry.pool_session_id)
        } else {
            None
        }
    }

    /// Like `resolve`, but marks the session in use until the result is dropped.
    pub fn acquire(&self, token: &str) -> Option<InUse<'_>> {
        let mut map = self.inner.lock().expect("session registry poisoned");
        let entry = map.get_mut(token)?;
        entry.in_use += 1;
        Some(InUse {
            registry: self,
            token: token.to_string(),
            pool_session_id: entry.pool_session_id,
        })
    }

    /// Whether the session of this token was swept and not created again.
    pub fn is_expired(&self, token: &str) -> bool {
        let expired = self.expired.lock().expect("expired tokens poisoned");
        expired.iter().any(|t| t == token)
    }

    fn forget_expired(&self, token: &str) {
        let mut expired = self.expired.lock().expect("expired tokens poisoned");
        expired.retain(|t| t != token);
    }

    /// Insert or replace the mapping. Returns the previous pool session id, if any.
    pub fn put(&self, token: &str, pool_session_id: u64) -> Option<u64> {
        self.forget_expired(token);
        let mut map = self.inner.lock().expect("session registry poisoned");
        map.insert(token.to_string(), Entry::new(pool_session_id))
            .map(|e| e.pool_session_id)
    }

    /// Insert only if no entry exists for `token`. Returns Some(existing_id) when
    /// an entry was already present (and the caller's value was NOT stored).
    /// Returns None when the insert succeeded.
    pub fn put_if_absent(&self, token: &str, pool_session_id: u64) -> Option<u64> {
        self.forget_expired(token);
        let mut map = self.inner.lock().expect("session registry poisoned");
        match map.entry(token.to_string()) {
            std::collections::hash_map::Entry::Occupied(e) => Some(e.get().pool_session_id),
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(Entry::new(pool_session_id));
                None
            }
        }
    }

    pub fn remove(&self, token: &str) -> Option<u64> {
        let mut map = self.inner.lock().expect("session registry poisoned");
        map.remove(token).map(|e| e.pool_session_id)
    }

    /// Remove entries idle for longer than `ttl`, skipping those in use. Returns
    /// the pool session ids of evicted entries so the caller can destroy them.
    pub fn sweep_idle(&self, ttl: std::time::Duration) -> Vec<u64> {
        let now = Instant::now();
        let mut map = self.inner.lock().expect("session registry poisoned");
        let stale: Vec<String> = map
            .iter()
            .filter_map(|(k, v)| {
                if v.in_use == 0 && now.duration_since(v.last_touched) > ttl {
                    Some(k.clone())
                } else {
                    None
                }
            })
            .collect();
        let evicted = stale
            .iter()
            .filter_map(|k| map.remove(k).map(|e| e.pool_session_id))
            .collect();
        // Still under the map lock, so no request sees the token as unknown.
        let mut expired = self.expired.lock().expect("expired tokens poisoned");
        expired.extend(stale);
        let excess = expired.len().saturating_sub(MAX_EXPIRED);
        expired.drain(..excess);
        evicted
    }

    /// Spawn the idle-session sweeper exactly once. Subsequent calls are no-ops.
    pub fn start_sweeper(&'static self) -> Result<(), String> {
        use std::sync::atomic::{AtomicBool, Ordering};
        static STARTED: AtomicBool = AtomicBool::new(false);
        if STARTED.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        std::thread::Builder::new()
            .name("flight-session-sweeper".into())
            .spawn(move || {
                let ttl = session_ttl();
                loop {
                    std::thread::sleep(ttl.clamp(MIN_SWEEP, MAX_SWEEP));
                    let evicted = self.sweep_idle(ttl);
                    for sid in evicted {
                        let _ = trex_pool_client::destroy_session(sid);
                    }
                }
            })
            .map_err(|e| format!("spawn flight-session-sweeper: {e}"))?;
        Ok(())
    }

    pub fn instance() -> &'static SessionRegistry {
        use std::sync::OnceLock;
        static INSTANCE: OnceLock<SessionRegistry> = OnceLock::new();
        INSTANCE.get_or_init(SessionRegistry::new)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_returns_inserted_session_id() {
        let r = SessionRegistry::new();
        assert!(r.resolve("a").is_none());
        let prev = r.put("a", 42);
        assert!(prev.is_none());
        assert_eq!(r.resolve("a"), Some(42));
    }

    #[test]
    fn put_returns_previous_id_on_replace() {
        let r = SessionRegistry::new();
        r.put("a", 1);
        let prev = r.put("a", 2);
        assert_eq!(prev, Some(1));
        assert_eq!(r.resolve("a"), Some(2));
    }

    #[test]
    fn remove_returns_and_clears() {
        let r = SessionRegistry::new();
        r.put("a", 7);
        assert_eq!(r.remove("a"), Some(7));
        assert!(r.resolve("a").is_none());
    }

    #[test]
    fn sweep_evicts_only_idle_entries() {
        use std::time::Duration;
        let r = SessionRegistry::new();
        r.put("fresh", 1);
        r.put("old", 2);
        // Force "old" past the TTL by rewriting its timestamp.
        {
            let mut map = r.inner.lock().unwrap();
            let e = map.get_mut("old").unwrap();
            e.last_touched = Instant::now() - Duration::from_secs(3600);
        }
        let evicted = r.sweep_idle(Duration::from_secs(60));
        assert_eq!(evicted, vec![2]);
        assert!(r.resolve("fresh").is_some());
        assert!(r.resolve("old").is_none());
    }

    fn age(r: &SessionRegistry, token: &str) {
        let mut map = r.inner.lock().unwrap();
        map.get_mut(token).unwrap().last_touched = Instant::now() - Duration::from_secs(3600);
    }

    #[test]
    fn sweep_skips_a_session_in_use_and_its_idle_time_restarts_after() {
        let r = SessionRegistry::new();
        r.put("a", 1);
        let first = r.acquire("a").expect("known");
        let second = r.acquire("a").expect("known");
        assert_eq!(first.pool_session_id, 1);
        age(&r, "a");
        assert!(r.sweep_idle(Duration::from_secs(60)).is_empty());
        drop(first);
        age(&r, "a");
        assert!(r.sweep_idle(Duration::from_secs(60)).is_empty());
        drop(second);
        assert!(r.sweep_idle(Duration::from_secs(60)).is_empty());
        age(&r, "a");
        assert_eq!(r.sweep_idle(Duration::from_secs(60)), vec![1]);
    }

    #[test]
    fn a_swept_token_is_expired_until_created_again() {
        let r = SessionRegistry::new();
        r.put("a", 1);
        assert!(!r.is_expired("a"));
        age(&r, "a");
        r.sweep_idle(Duration::from_secs(60));
        assert!(r.is_expired("a"));
        assert!(r.acquire("a").is_none());
        assert!(!r.is_expired("never-seen"));
        r.put_if_absent("a", 2);
        assert!(!r.is_expired("a"));
        // Destroyed on request, so nothing expired.
        r.remove("a");
        assert!(!r.is_expired("a"));
    }

    #[test]
    fn expired_tokens_are_bounded() {
        let r = SessionRegistry::new();
        for i in 0..MAX_EXPIRED + 5 {
            r.inner.lock().unwrap().insert(i.to_string(), Entry::new(i as u64));
        }
        std::thread::sleep(Duration::from_millis(2));
        r.sweep_idle(Duration::ZERO);
        assert_eq!(r.expired.lock().unwrap().len(), MAX_EXPIRED);
    }

    #[test]
    fn releasing_a_replaced_session_leaves_the_new_one_alone() {
        let r = SessionRegistry::new();
        r.put("a", 1);
        let old = r.acquire("a").expect("known");
        r.remove("a");
        r.put("a", 2);
        let _new = r.acquire("a").expect("known");
        drop(old);
        assert_eq!(r.inner.lock().unwrap()["a"].in_use, 1);
    }

    #[test]
    fn instance_returns_singleton() {
        let a = SessionRegistry::instance() as *const _;
        let b = SessionRegistry::instance() as *const _;
        assert_eq!(a, b);
    }

    #[test]
    fn start_sweeper_is_idempotent() {
        assert!(SessionRegistry::instance().start_sweeper().is_ok());
        assert!(SessionRegistry::instance().start_sweeper().is_ok());
    }

    #[test]
    fn put_if_absent_returns_none_on_first_insert() {
        let r = SessionRegistry::new();
        assert!(r.put_if_absent("a", 1).is_none());
        assert_eq!(r.resolve("a"), Some(1));
    }

    #[test]
    fn put_if_absent_returns_existing_on_collision() {
        let r = SessionRegistry::new();
        r.put("a", 1);
        let existing = r.put_if_absent("a", 999);
        assert_eq!(existing, Some(1));
        // Original is preserved.
        assert_eq!(r.resolve("a"), Some(1));
    }
}
