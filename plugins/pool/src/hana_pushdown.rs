//! HANA query pushdown: offer each statement to the `hana_scan` rewriter.
//!
//! When `TREX_HANA_PUSHDOWN` is `on` or `strict` and the `hana_scan` extension
//! exports `trex_hana_pushdown_rewrite`, a read whose tables all live in one
//! attached HANA catalog runs on HANA as one statement:
//!
//! ```sql
//! SELECT CAST("c1" AS <type>) AS "<name>", …
//! FROM trex_hana_scan_attached('<alias>', '<hana sql>', session_id => '<id>' [, params => '<token>'])
//! ```
//!
//! The names and types come from `DESCRIBE <statement>` on the session
//! connection (run with the statement's parameter values), so the result has
//! DuckDB's own output schema. Anything the pool cannot verify declines, and a
//! declined statement runs as before.
//!
//! Parameters (`$n`): the rewriter translates the statement with the type
//! DuckDB binds each parameter to, and checks this execution's values against
//! the translation (sqlrender-core's `admits`). Values it does not admit (a
//! non-ASCII text under `upper`, say) decline, so that execution runs on DuckDB
//! (counted as declined; `strict` fails it). Admitted values stay in `hana_scan`
//! under a token until the pushed statement has run; the scan binds them to the
//! HANA statement's `?`. Values never appear in SQL text, logs, errors or stats.
//!
//! Only a statement that names a table of an attached HANA catalog is a
//! candidate (`trex_hana_pushdown_classify`, and for one- or two-part names the
//! session's default database and search path). Any other statement runs
//! unchanged and uncounted in every mode, `strict` included.
//!
//! Modes: `on` (default, also when unset) runs the original statement when the rewriter
//! declines or the pushed statement fails. `off` never calls the rewriter.
//! `strict` (tests only) returns the decline or the error instead. Any other
//! value is `off`, with one warning naming the accepted values.
//!
//! Logs carry the decline reason and a statement hash, never SQL text.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use duckdb::Connection;
use tracing::{debug, warn};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    Off,
    On,
    Strict,
}

/// The accepted values, as the warning for any other value names them.
const ACCEPTED_MODES: &str = "off | on | strict";

/// The mode for a `TREX_HANA_PUSHDOWN` value, and whether the value was
/// recognised. Unset (or blank) is `on`; `off`, `on` and `strict` are accepted
/// in any case; anything else is `off`, so a typo never turns pushdown on.
pub(crate) fn parse_mode(raw: Option<&str>) -> (Mode, bool) {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        None | Some("") | Some("on") => (Mode::On, true),
        Some("off") => (Mode::Off, true),
        Some("strict") => (Mode::Strict, true),
        Some(_) => (Mode::Off, false),
    }
}

/// `TREX_HANA_PUSHDOWN`, read once per process; an unrecognised value is
/// warned about once, without echoing it.
pub(crate) fn mode() -> Mode {
    static MODE: OnceLock<Mode> = OnceLock::new();
    *MODE.get_or_init(|| {
        let (mode, recognised) = parse_mode(std::env::var("TREX_HANA_PUSHDOWN").ok().as_deref());
        if !recognised {
            warn!(
                accepted = ACCEPTED_MODES,
                "TREX_HANA_PUSHDOWN has an unrecognised value; HANA pushdown is off"
            );
        }
        mode
    })
}

// ---------------------------------------------------------------------------
// Counters exposed through trex_hana_pushdown_stats()
// ---------------------------------------------------------------------------

#[derive(Default)]
pub(crate) struct Stats {
    /// The pushed-down statement ran and its result was returned.
    pub pushed: AtomicU64,
    /// A candidate read was not pushed down (rewriter or pool check declined).
    pub declined: AtomicU64,
    /// The pushed-down statement failed and the original ran instead (`on`).
    pub fell_back: AtomicU64,
    /// The pushed-down statement failed and its error was returned (`strict`,
    /// or `on` when the failure left the session's transaction aborted).
    pub failed: AtomicU64,
}

impl Stats {
    pub(crate) const fn new() -> Self {
        Stats {
            pushed: AtomicU64::new(0),
            declined: AtomicU64::new(0),
            fell_back: AtomicU64::new(0),
            failed: AtomicU64::new(0),
        }
    }

    fn bump(counter: &AtomicU64) {
        counter.fetch_add(1, Ordering::Relaxed);
    }
}

pub(crate) static STATS: Stats = Stats::new();

// ---------------------------------------------------------------------------
// C ABI exported by hana_scan (Task 6)
// ---------------------------------------------------------------------------

/// Filled by `trex_hana_pushdown_rewrite`. Every buffer is owned by the
/// `hana_scan` extension (UTF-8, not NUL-terminated, may be null when its
/// length is 0) and released by `trex_hana_pushdown_free`, which the pool calls
/// exactly once after every rewrite call, whatever it returned.
///
/// Both functions must be thread-safe: every pool session calls them from its
/// own thread, concurrently and without a lock. The pool keeps the resolved
/// function pointers for the life of the process; that is sound because
/// DuckDB never unloads (dlcloses) a loaded extension, and the RTLD_NOLOAD
/// handle the pool opens adds a reference that it never releases.
#[repr(C)]
pub struct TrexHanaPushdown {
    pub alias_ptr: *mut u8,
    pub alias_len: usize,
    pub hana_sql_ptr: *mut u8,
    pub hana_sql_len: usize,
    pub columns: usize,
    pub reason_ptr: *mut u8,
    pub reason_len: usize,
    /// When rewritten with parameters: the token under which `hana_scan` keeps
    /// this execution's values (0 for none), released with
    /// `trex_hana_pushdown_release_params` after the pushed statement ran.
    pub params_token: u64,
}

/// One parameter passed to `trex_hana_pushdown_rewrite`: its type code (see
/// [`param_type_code`]) and this execution's value as text.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct TrexHanaParam {
    pub type_code: u32,
    pub is_null: u32,
    pub value_ptr: *const u8,
    pub value_len: usize,
}

/// The ABI's code for a DuckDB parameter type (`duckdb_param_type`): 1 VARCHAR,
/// 2 TINYINT, 3 SMALLINT, 4 INTEGER, 5 BIGINT, 0 anything else (including a
/// parameter whose type DuckDB could not resolve).
pub(crate) fn param_type_code(duckdb_type: u32) -> u32 {
    use duckdb::ffi;
    match duckdb_type {
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_VARCHAR => 1,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_TINYINT => 2,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_SMALLINT => 3,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_INTEGER => 4,
        ffi::DUCKDB_TYPE_DUCKDB_TYPE_BIGINT => 5,
        _ => 0,
    }
}

impl TrexHanaPushdown {
    fn empty() -> Self {
        TrexHanaPushdown {
            alias_ptr: std::ptr::null_mut(),
            alias_len: 0,
            hana_sql_ptr: std::ptr::null_mut(),
            hana_sql_len: 0,
            columns: 0,
            reason_ptr: std::ptr::null_mut(),
            reason_len: 0,
            params_token: 0,
        }
    }
}

/// The ABI version this pool speaks; `trex_hana_pushdown_abi_version` of the
/// loaded `hana_scan` must return the same, or the pool uses no rewriter.
pub(crate) const ABI_VERSION: u32 = 2;

pub(crate) type AbiVersionFn = unsafe extern "C" fn() -> u32;
/// `trex_hana_pushdown_rewrite(sql, sql_len, session_id, params, params_len, out)`.
pub(crate) type RewriteFn =
    unsafe extern "C" fn(*const u8, usize, u64, *const TrexHanaParam, usize, *mut TrexHanaPushdown) -> i32;
/// `trex_hana_pushdown_release_params(token)`: drops the values kept under a
/// token; 1 when there were any.
pub(crate) type ReleaseParamsFn = unsafe extern "C" fn(u64) -> i32;
pub(crate) type FreeFn = unsafe extern "C" fn(*mut TrexHanaPushdown);
/// `trex_hana_pushdown_classify`: 0 names no HANA table, 1 names one (or
/// cannot tell), 2 has one- or two-part names only.
pub(crate) type ClassifyFn = unsafe extern "C" fn(*const u8, usize) -> i32;
/// `trex_hana_pushdown_release_session`: closes the HANA connections pooled
/// for a pool session; returns how many.
pub(crate) type ReleaseFn = unsafe extern "C" fn(u64) -> usize;

/// What a statement's table names say about the attached HANA catalogs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Names {
    /// No table name can be a HANA table.
    NoHana,
    /// A name is qualified with an attached HANA alias, or it cannot be told.
    Hana,
    /// Only one- or two-part names, which the session's default database or
    /// search path may resolve to a HANA catalog.
    Unqualified,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Rewrite {
    pub alias: String,
    pub hana_sql: String,
    pub columns: usize,
    /// The token of the values kept for the scan; 0 for none.
    pub params_token: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Offer {
    Rewritten(Rewrite),
    Declined(String),
}

/// The `hana_scan` entry points. Tests build it from fake functions.
#[derive(Clone, Copy)]
pub(crate) struct Rewriter {
    rewrite: RewriteFn,
    free: FreeFn,
    classify: ClassifyFn,
    release: ReleaseFn,
    release_params: ReleaseParamsFn,
}

unsafe fn owned_str(ptr: *const u8, len: usize) -> Option<String> {
    if len == 0 {
        return Some(String::new());
    }
    if ptr.is_null() {
        return None;
    }
    std::str::from_utf8(std::slice::from_raw_parts(ptr, len))
        .ok()
        .map(str::to_owned)
}

impl Rewriter {
    pub(crate) fn new(
        rewrite: RewriteFn,
        free: FreeFn,
        classify: ClassifyFn,
        release: ReleaseFn,
        release_params: ReleaseParamsFn,
    ) -> Self {
        Rewriter { rewrite, free, classify, release, release_params }
    }

    /// Drop the parameter values kept under `token` (0: nothing kept).
    pub(crate) fn release_params(&self, token: u64) {
        if token != 0 {
            // SAFETY: the ABI contract above.
            unsafe { (self.release_params)(token) };
        }
    }

    /// Close the HANA connections pooled for `session_id`; returns how many.
    pub(crate) fn release_session(&self, session_id: u64) -> usize {
        // SAFETY: the ABI contract above.
        unsafe { (self.release)(session_id) }
    }

    pub(crate) fn classify(&self, sql: &str) -> Names {
        // SAFETY: the ABI contract above; `sql` outlives the call.
        match unsafe { (self.classify)(sql.as_ptr(), sql.len()) } {
            0 => Names::NoHana,
            2 => Names::Unqualified,
            _ => Names::Hana,
        }
    }

    /// Offer `sql` for one execution in session `session_id`, with `$n` of
    /// type code `types[n - 1]` and value `params[n - 1]`. A rewrite with a
    /// nonzero `params_token` must be released with [`Rewriter::release_params`].
    pub(crate) fn offer(&self, sql: &str, session_id: u64, types: &[u32], params: &[String]) -> Offer {
        if types.len() != params.len() {
            return Offer::Declined("parameter types and values differ in number".into());
        }
        let abi_params: Vec<TrexHanaParam> = types
            .iter()
            .zip(params)
            .map(|(&type_code, value)| TrexHanaParam {
                type_code,
                is_null: 0,
                value_ptr: value.as_ptr(),
                value_len: value.len(),
            })
            .collect();
        let mut out = TrexHanaPushdown::empty();
        // SAFETY: the ABI contract above; `sql`, `params` and `abi_params` outlive the call, `out` lives until
        // free returns.
        let rc = unsafe {
            (self.rewrite)(sql.as_ptr(), sql.len(), session_id, abi_params.as_ptr(), abi_params.len(), &mut out)
        };
        let offer = unsafe {
            match rc {
                1 => match (
                    owned_str(out.alias_ptr, out.alias_len),
                    owned_str(out.hana_sql_ptr, out.hana_sql_len),
                ) {
                    (Some(alias), Some(hana_sql)) if !alias.is_empty() && !hana_sql.is_empty() => {
                        Offer::Rewritten(Rewrite { alias, hana_sql, columns: out.columns, params_token: out.params_token })
                    }
                    _ => {
                        self.release_params(out.params_token);
                        Offer::Declined("rewriter returned an empty or invalid rewrite".into())
                    }
                },
                0 => match owned_str(out.reason_ptr, out.reason_len) {
                    Some(reason) if !reason.is_empty() => Offer::Declined(reason),
                    _ => Offer::Declined("rewriter declined without a reason".into()),
                },
                _ => Offer::Declined("rewriter returned an unknown status".into()),
            }
        };
        unsafe { (self.free)(&mut out) };
        offer
    }
}

/// How long a failed symbol lookup is trusted before looking again: `hana_scan`
/// usually loads after the pool, so the first lookups may run before it exists.
const NEGATIVE_LOOKUP_TTL: Duration = Duration::from_secs(5);

/// Resolve the rewriter in the process, or None when `hana_scan` (or a build
/// of it with the rewriter) is not loaded.
///
/// Lock-free on the hot path: once found, one `OnceLock` read; while not
/// found, one atomic read and a clock read per statement, and at most one
/// lookup (`dlsym`, then a `/proc/self/maps` scan) per
/// [`NEGATIVE_LOOKUP_TTL`] across all threads.
pub(crate) fn rewriter() -> Option<Rewriter> {
    if let Some(r) = FOUND.get() {
        return Some(*r);
    }
    if ABI_MISMATCH.load(Ordering::Relaxed) || !lookup_due(&LOOKUP_DUE_MS, elapsed_ms()) {
        return None;
    }
    match unsafe { discover_rewriter() } {
        Lookup::Found(r) => Some(*FOUND.get_or_init(|| r)),
        Lookup::Missing => None,
        Lookup::Mismatch(found) => {
            // Logged once: the flag also ends the lookups, as the loaded
            // hana_scan does not change.
            if !ABI_MISMATCH.swap(true, Ordering::Relaxed) {
                warn!(
                    expected = ABI_VERSION,
                    found = ?found,
                    "hana_scan's pushdown ABI does not match the pool's; HANA pushdown is off"
                );
            }
            None
        }
    }
}

/// Set once a loaded `hana_scan` turned out to speak another ABI version.
static ABI_MISMATCH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// What a rewriter lookup found.
enum Lookup {
    Found(Rewriter),
    /// No `hana_scan` with the rewriter is loaded (yet).
    Missing,
    /// A `hana_scan` with the rewriter is loaded, but its ABI version is not
    /// [`ABI_VERSION`] (`None`: it exports no version).
    Mismatch(Option<u32>),
}

/// Accept the rewriter's entry points only when `version` is [`ABI_VERSION`].
fn check_abi(version: Option<u32>, rewriter: Rewriter) -> Lookup {
    match version {
        Some(v) if v == ABI_VERSION => Lookup::Found(rewriter),
        other => Lookup::Mismatch(other),
    }
}

/// The rewriter, once found.
static FOUND: OnceLock<Rewriter> = OnceLock::new();

/// Called when the pool destroys session `session_id`. A pushed read runs with
/// `session_id => '<id>'`, so it borrows (and leaves open) a HANA connection
/// pooled for the session. pgwire and the runtime evict theirs when their
/// session ends (`trex_hana_evict_session`) and reuse it until then; every
/// other pool caller (cache, flight, transform, fhir, etl, …) only destroys
/// the session, so the pool closes them here. Nothing to do while no rewriter
/// was found: no statement of this process was pushed down.
pub(crate) fn release_session(session_id: u64) {
    release_session_with(FOUND.get().copied(), session_id);
}

fn release_session_with(rewriter: Option<Rewriter>, session_id: u64) -> usize {
    match rewriter {
        Some(r) => r.release_session(session_id),
        None => 0,
    }
}

/// How many rewriter lookups (`dlsym`, then a `/proc/self/maps` scan) ran.
static LOOKUPS: AtomicU64 = AtomicU64::new(0);

/// Milliseconds since [`START`] after which the next lookup may run; 0 = now.
static LOOKUP_DUE_MS: AtomicU64 = AtomicU64::new(0);
static START: OnceLock<Instant> = OnceLock::new();

fn elapsed_ms() -> u64 {
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// True when a lookup is due at `now_ms`; then the next one is pushed out by
/// [`NEGATIVE_LOOKUP_TTL`], so of threads racing here only one looks up.
fn lookup_due(due: &AtomicU64, now_ms: u64) -> bool {
    let at = due.load(Ordering::Relaxed);
    if now_ms < at {
        return false;
    }
    let next = now_ms + NEGATIVE_LOOKUP_TTL.as_millis() as u64;
    due.compare_exchange(at, next, Ordering::Relaxed, Ordering::Relaxed).is_ok()
}

/// Same strategy as trex-pool-client: RTLD_DEFAULT first, then the loaded
/// `hana_scan` library (DuckDB loads extensions with RTLD_LOCAL). The entry
/// points are used only when `trex_hana_pushdown_abi_version` matches.
unsafe fn discover_rewriter() -> Lookup {
    LOOKUPS.fetch_add(1, Ordering::Relaxed);
    const REWRITE: &[u8] = b"trex_hana_pushdown_rewrite\0";
    const FREE: &[u8] = b"trex_hana_pushdown_free\0";
    const CLASSIFY: &[u8] = b"trex_hana_pushdown_classify\0";
    const RELEASE: &[u8] = b"trex_hana_pushdown_release_session\0";
    const RELEASE_PARAMS: &[u8] = b"trex_hana_pushdown_release_params\0";
    const ABI: &[u8] = b"trex_hana_pushdown_abi_version\0";
    let lookup = |handle: *mut libc::c_void| -> Lookup {
        let rewrite = libc::dlsym(handle, REWRITE.as_ptr() as *const _);
        let free = libc::dlsym(handle, FREE.as_ptr() as *const _);
        let classify = libc::dlsym(handle, CLASSIFY.as_ptr() as *const _);
        let release = libc::dlsym(handle, RELEASE.as_ptr() as *const _);
        let release_params = libc::dlsym(handle, RELEASE_PARAMS.as_ptr() as *const _);
        if rewrite.is_null() {
            return Lookup::Missing;
        }
        // Read the version before trusting any other symbol's signature.
        let abi = libc::dlsym(handle, ABI.as_ptr() as *const _);
        let version = (!abi.is_null()).then(|| std::mem::transmute::<*mut libc::c_void, AbiVersionFn>(abi)());
        if version != Some(ABI_VERSION)
            || free.is_null()
            || classify.is_null()
            || release.is_null()
            || release_params.is_null()
        {
            // Another ABI: the other symbols' signatures are not known.
            return Lookup::Mismatch(version);
        }
        let rewriter = Rewriter::new(
            std::mem::transmute::<*mut libc::c_void, RewriteFn>(rewrite),
            std::mem::transmute::<*mut libc::c_void, FreeFn>(free),
            std::mem::transmute::<*mut libc::c_void, ClassifyFn>(classify),
            std::mem::transmute::<*mut libc::c_void, ReleaseFn>(release),
            std::mem::transmute::<*mut libc::c_void, ReleaseParamsFn>(release_params),
        );
        check_abi(version, rewriter)
    };
    match lookup(libc::RTLD_DEFAULT) {
        Lookup::Missing => {}
        found => return found,
    }
    let Ok(maps) = std::fs::read_to_string("/proc/self/maps") else {
        return Lookup::Missing;
    };
    for line in maps.lines() {
        let Some(start) = line.find('/') else { continue };
        let path = &line[start..];
        let base = path.rsplit('/').next().unwrap_or("");
        let named = base.starts_with("hana_scan.") || base.starts_with("libhana_scan.");
        let ext = base.ends_with(".trex") || base.ends_with(".duckdb_extension") || base.ends_with(".so");
        if !(named && ext) {
            continue;
        }
        let Ok(c_path) = std::ffi::CString::new(path) else { continue };
        let handle = libc::dlopen(c_path.as_ptr(), libc::RTLD_NOLOAD | libc::RTLD_NOW);
        if handle.is_null() {
            continue;
        }
        match lookup(handle) {
            Lookup::Missing => {}
            found => return found,
        }
    }
    Lookup::Missing
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/// FNV-1a over the statement bytes: stable across processes, so a decline
/// logged on one node can be matched to the same statement elsewhere.
pub(crate) fn statement_hash(sql: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in sql.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// True when the first keyword (after whitespace, comments and opening
/// parentheses) starts a query: SELECT, WITH or DuckDB's FROM-first form.
/// Only these statements are offered to the rewriter and counted.
pub(crate) fn is_candidate(sql: &str) -> bool {
    let mut rest = sql;
    loop {
        let trimmed = rest.trim_start();
        if let Some(r) = trimmed.strip_prefix("--") {
            match r.find('\n') {
                Some(i) => rest = &r[i + 1..],
                None => return false,
            }
        } else if let Some(r) = trimmed.strip_prefix("/*") {
            match r.find("*/") {
                Some(i) => rest = &r[i + 2..],
                None => return false,
            }
        } else if let Some(r) = trimmed.strip_prefix('(') {
            rest = r;
        } else {
            rest = trimmed;
            break;
        }
    }
    let word: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect::<String>()
        .to_ascii_uppercase();
    match word.as_str() {
        "SELECT" | "FROM" => true,
        "WITH" => !top_level_words(rest).iter().any(|w| {
            matches!(w.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "COPY" | "CREATE")
        }),
        _ => false,
    }
}

/// Upper-cased words outside parentheses, quotes, strings and comments: for
/// `WITH a AS (…) INSERT …` the main statement's keyword is among them.
fn top_level_words(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let (mut i, mut depth) = (0usize, 0usize);
    let mut words = Vec::new();
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        if c == '-' && next == Some('-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && next == Some('*') {
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            i += 2;
        } else if c == '\'' || c == '"' {
            i += 1;
            while i < chars.len() {
                if chars[i] == c {
                    if chars.get(i + 1) == Some(&c) {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            i += 1;
        } else if c == '(' {
            depth += 1;
            i += 1;
        } else if c == ')' {
            depth = depth.saturating_sub(1);
            i += 1;
        } else if is_ident_char(c) {
            let start = i;
            while i < chars.len() && is_ident_char(chars[i]) {
                i += 1;
            }
            if depth == 0 {
                words.push(chars[start..i].iter().collect::<String>().to_uppercase());
            }
        } else {
            i += 1;
        }
    }
    words
}

fn is_ident_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// Ruling G, fail-closed: true when any of the session's temporary tables or
/// views may be named by the statement. The pool has no SQL parser, so it
/// over-approximates: a name made of identifier characters matches any
/// identifier-character run anywhere in the text (inside quotes, strings and
/// comments too), case-insensitively; any other name matches as a substring,
/// as written or with its double quotes doubled. A false match only declines.
pub(crate) fn names_temp_relation(sql: &str, temp_names: &[String]) -> bool {
    if temp_names.is_empty() {
        return false;
    }
    let lower = sql.to_lowercase();
    let words: std::collections::HashSet<&str> = lower
        .split(|c: char| !is_ident_char(c))
        .filter(|w| !w.is_empty())
        .collect();
    temp_names.iter().any(|name| {
        let name = name.to_lowercase();
        if name.is_empty() {
            return false;
        }
        if name.chars().all(is_ident_char) {
            words.contains(name.as_str())
        } else {
            lower.contains(&name) || lower.contains(&name.replace('"', "\"\""))
        }
    })
}

fn quote_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

fn quote_literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// One row of `DESCRIBE <statement>`: DuckDB's output name and type.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DescribedColumn {
    pub name: String,
    pub data_type: String,
}

/// The statement that runs instead of the original: the scan's columns are
/// `c1`…`cN` (the rewriter aliases its select list that way), cast to the
/// type and renamed to the name DuckDB reports for the original statement.
/// A nonzero `params_token` names the parameter values `hana_scan` keeps for
/// the HANA statement (never the values themselves).
pub(crate) fn wrapper_sql(
    alias: &str,
    hana_sql: &str,
    session_id: u64,
    params_token: u64,
    described: &[DescribedColumn],
) -> String {
    let columns: Vec<String> = described
        .iter()
        .enumerate()
        .map(|(i, c)| {
            format!(
                "CAST({} AS {}) AS {}",
                quote_ident(&format!("c{}", i + 1)),
                c.data_type,
                quote_ident(&c.name)
            )
        })
        .collect();
    let params = if params_token == 0 {
        String::new()
    } else {
        format!(", params => {}", quote_literal(&params_token.to_string()))
    };
    format!(
        "SELECT {} FROM trex_hana_scan_attached({}, {}, session_id => {}{})",
        columns.join(", "),
        quote_literal(alias),
        quote_literal(hana_sql),
        quote_literal(&session_id.to_string()),
        params
    )
}

// ---------------------------------------------------------------------------
// The hook
// ---------------------------------------------------------------------------

/// What the hook needs from the session connection. The pool implements it
/// over a DuckDB connection; tests fake it.
pub(crate) trait Session {
    type Output;
    fn run(&self, sql: &str, params: &[String]) -> Result<Self::Output, String>;
    /// `DESCRIBE sql`, run with the statement's parameter values.
    fn describe(&self, sql: &str, params: &[String]) -> Result<Vec<DescribedColumn>, String>;
    /// The type code ([`param_type_code`]) DuckDB binds each of the
    /// statement's parameters to, in order.
    fn param_types(&self, sql: &str) -> Result<Vec<u32>, String>;
    fn alias_attached(&self, alias: &str) -> Result<bool, String>;
    /// Whether a HANA catalog is attached, and whether the session's default
    /// database or search path names one.
    fn hana_attached(&self) -> Result<HanaAttached, String>;
    fn temp_relations(&self) -> Result<Vec<String>, String>;
    /// Number of statements DuckDB's parser finds in `sql`.
    fn statement_count(&self, sql: &str) -> Result<usize, String>;
    /// True when the session is inside an explicit transaction (or the check
    /// failed): a failing pushed statement would abort the user's transaction.
    fn in_explicit_transaction(&self) -> bool;
    /// False when the connection cannot run a statement any more (e.g. the
    /// failed pushed statement aborted an explicit transaction).
    fn usable(&self) -> bool;
}

fn log_decline(reason: &str, hash: &str) {
    let reason: String = reason.chars().take(256).collect();
    debug!(reason = %reason, statement_hash = %hash, "HANA pushdown declined");
}

fn decline<S: Session>(
    mode: Mode,
    stats: &Stats,
    session: &S,
    sql: &str,
    params: &[String],
    reason: &str,
    hash: &str,
) -> Result<S::Output, String> {
    Stats::bump(&stats.declined);
    log_decline(reason, hash);
    if mode == Mode::Strict {
        return Err(format!("HANA pushdown declined: {reason}"));
    }
    session.run(sql, params)
}

/// What [`Session::hana_attached`] reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HanaAttached {
    /// At least one HANA catalog is attached.
    pub any: bool,
    /// The default database, or a search path entry, is a HANA catalog.
    pub by_default: bool,
}

/// True when `sql` may read a table of an attached HANA catalog, so it is a
/// pushdown candidate. A failed check counts as may.
fn names_hana<S: Session>(mode: Mode, rewriter: Option<Rewriter>, session: &S, sql: &str) -> bool {
    let names = match rewriter {
        Some(rewriter) => rewriter.classify(sql),
        // `strict` without the rewriter: nothing can be classified; only "is
        // any HANA catalog attached" remains. Conservative: while one is
        // attached, every query (including `SELECT 1` and pgwire's
        // trex_hana_evict_session) is then a candidate, counted as declined
        // ("hana_scan rewriter not loaded"), and `strict` fails it. That only
        // happens with a hana_scan build without the rewriter, and `strict` is
        // for tests.
        None if mode == Mode::Strict => {
            return session.hana_attached().map_or(true, |attached| attached.any)
        }
        // `on`: nothing can be pushed without the rewriter and every statement
        // runs on the DuckDB path anyway, so none is a candidate and no
        // catalog is queried (a deployment without hana_scan pays nothing).
        None => return false,
    };
    match names {
        Names::NoHana => false,
        Names::Hana => true,
        Names::Unqualified => session.hana_attached().map_or(true, |attached| attached.by_default),
    }
}

/// The catalog part of each `search_path` entry (`"h".cdm`, `h`, `cdm`):
/// the first dotted part, unquoted. A one-part entry may be a catalog or a
/// schema, so it is returned too.
pub(crate) fn search_path_catalogs(search_path: &str) -> Vec<String> {
    search_path
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(|entry| {
            let first = match entry.strip_prefix('"') {
                Some(rest) => rest.split('"').next().unwrap_or(""),
                None => entry.split('.').next().unwrap_or(""),
            };
            first.trim().to_string()
        })
        .collect()
}

/// Run `sql` on `session`, pushed down to HANA when `mode` and `rewriter`
/// allow it and every check passes.
pub(crate) fn execute<S: Session>(
    mode: Mode,
    rewriter: Option<Rewriter>,
    stats: &Stats,
    session: &S,
    session_id: u64,
    sql: &str,
    params: &[String],
) -> Result<S::Output, String> {
    if mode == Mode::Off || !is_candidate(sql) || !names_hana(mode, rewriter, session, sql) {
        return session.run(sql, params);
    }
    let hash = statement_hash(sql);
    let reject = |reason: &str| decline(mode, stats, session, sql, params, reason, &hash);
    // duckdb-rs `prepare` executes every statement but the last: DESCRIBE of
    // `SELECT 1; INSERT …` would run the INSERT, and a fallback would run it again.
    if !matches!(session.statement_count(sql), Ok(1)) {
        return reject("not exactly one statement");
    }
    if session.in_explicit_transaction() {
        return reject("explicit transaction");
    }
    let Some(rewriter) = rewriter else {
        return reject("hana_scan rewriter not loaded");
    };
    // Bind first: the engine then has listed and bound every name the
    // statement reads, and the rewriter resolves names to exactly what it
    // bound (case twins included; see hana_scan's hana_engine_listing).
    let described = match session.describe(sql, params) {
        Ok(d) if !d.is_empty() => d,
        Ok(_) => return reject("DESCRIBE returned no columns"),
        Err(_) => return reject("DESCRIBE failed"),
    };
    let types = if params.is_empty() {
        Vec::new()
    } else {
        match session.param_types(sql) {
            Ok(types) if types.len() == params.len() => types,
            Ok(_) => return reject("parameter count differs from the statement's"),
            Err(_) => return reject("parameter types could not be read"),
        }
    };
    // The rewriter translates with the parameter types and checks this
    // execution's values; values it does not admit decline (this execution
    // runs on DuckDB).
    let rewrite = match rewriter.offer(sql, session_id, &types, params) {
        Offer::Rewritten(r) => r,
        Offer::Declined(reason) => return reject(&reason),
    };
    // The values kept for the scan are dropped when this returns, whatever ran.
    let _kept = KeptParams { rewriter, token: rewrite.params_token };
    // Ruling C: the catalog may have been detached while the registry still
    // holds the alias; only a database DuckDB still lists may run the query.
    if !matches!(session.alias_attached(&rewrite.alias), Ok(true)) {
        return reject("alias is not attached");
    }
    // Ruling G: a temp table or view can shadow a 1- or 2-part name.
    match session.temp_relations() {
        Ok(names) if !names_temp_relation(sql, &names) => {}
        Ok(_) => return reject("statement may name a temporary table"),
        Err(_) => return reject("temporary tables could not be listed"),
    }
    if described.len() != rewrite.columns {
        return reject("rewritten column count differs from DESCRIBE");
    }
    let wrapper = wrapper_sql(&rewrite.alias, &rewrite.hana_sql, session_id, rewrite.params_token, &described);
    match session.run(&wrapper, &[]) {
        Ok(out) => {
            Stats::bump(&stats.pushed);
            Ok(out)
        }
        Err(e) => {
            // The error text may quote HANA SQL with the statement's literals: log the hash only.
            if mode == Mode::On && session.usable() {
                Stats::bump(&stats.fell_back);
                warn!(
                    reason = "pushed statement failed",
                    statement_hash = %hash,
                    "HANA pushdown failed; running the statement in DuckDB"
                );
                session.run(sql, params)
            } else {
                Stats::bump(&stats.failed);
                warn!(reason = "pushed statement failed", statement_hash = %hash, "HANA pushdown failed");
                Err(e)
            }
        }
    }
}

/// Releases the parameter values `hana_scan` keeps under `token` when dropped.
struct KeptParams {
    rewriter: Rewriter,
    token: u64,
}

impl Drop for KeptParams {
    fn drop(&mut self) {
        self.rewriter.release_params(self.token);
    }
}

// ---------------------------------------------------------------------------
// DuckDB session
// ---------------------------------------------------------------------------

pub(crate) struct DuckSession<'a, F> {
    pub conn: &'a Connection,
    pub run: F,
}

impl<'a, T, F> Session for DuckSession<'a, F>
where
    F: Fn(&Connection, &str, &[String]) -> Result<T, String>,
{
    type Output = T;

    fn run(&self, sql: &str, params: &[String]) -> Result<T, String> {
        (self.run)(self.conn, sql, params)
    }

    fn describe(&self, sql: &str, params: &[String]) -> Result<Vec<DescribedColumn>, String> {
        let mut stmt = self
            .conn
            .prepare(&format!("DESCRIBE {sql}"))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(duckdb::params_from_iter(params.iter()), |row| {
                Ok(DescribedColumn { name: row.get(0)?, data_type: row.get(1)? })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    fn alias_attached(&self, alias: &str) -> Result<bool, String> {
        // DuckDB matches catalog names case-insensitively, so compare that way. `type` is the
        // storage extension name hana_scan registers ("hana"), so an alias re-attached to
        // another kind of database does not pass.
        let mut stmt = self
            .conn
            .prepare(
                "SELECT 1 FROM duckdb_databases() WHERE lower(database_name) = lower(?) AND type = 'hana'",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(duckdb::params![alias]).map_err(|e| e.to_string())?;
        Ok(rows.next().map_err(|e| e.to_string())?.is_some())
    }

    fn hana_attached(&self) -> Result<HanaAttached, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT database_name, current_database(), current_setting('search_path') \
                 FROM duckdb_databases() WHERE type = 'hana'",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(duckdb::params![], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, Option<String>>(2)?))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        let by_default = rows.iter().any(|(name, current, search_path)| {
            let same = |other: &str| other.eq_ignore_ascii_case(name);
            current.as_deref().is_some_and(same)
                || search_path_catalogs(search_path.as_deref().unwrap_or("")).iter().any(|c| same(c))
        });
        Ok(HanaAttached { any: !rows.is_empty(), by_default })
    }

    fn temp_relations(&self) -> Result<Vec<String>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT table_name FROM duckdb_tables() WHERE temporary \
                 UNION ALL SELECT view_name FROM duckdb_views() WHERE temporary AND NOT internal",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(duckdb::params![], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    fn usable(&self) -> bool {
        self.conn.execute_batch("SELECT 1").is_ok()
    }

    fn statement_count(&self, sql: &str) -> Result<usize, String> {
        parser_statement_count(sql)
    }

    fn param_types(&self, sql: &str) -> Result<Vec<u32>, String> {
        parser_param_types(sql)
    }

    fn in_explicit_transaction(&self) -> bool {
        // duckdb-rs `Connection::is_autocommit()` always returns true (it is not
        // backed by the C API), so ask DuckDB: in autocommit every statement gets
        // a new global transaction id; inside BEGIN … COMMIT both reads agree.
        let read = || -> Result<Option<u64>, String> {
            let mut stmt = self
                .conn
                .prepare("SELECT current_transaction_id()")
                .map_err(|e| e.to_string())?;
            stmt.query_row(duckdb::params![], |row| row.get::<_, Option<u64>>(0))
                .map_err(|e| e.to_string())
        };
        match (read(), read()) {
            (Ok(Some(a)), Ok(Some(b))) => a == b,
            (Ok(None), Ok(None)) => false,
            _ => true,
        }
    }
}

/// A connection that only parses: `duckdb_extract_statements` needs a
/// `duckdb_connection`, and duckdb-rs keeps the session's private. Opened in
/// the extension entrypoint (`init_parser`) and never closed: the
/// `duckdb_database` handle a loadable extension receives is only valid while
/// LOAD runs, so it cannot be opened lazily from a session later.
struct ParserConn(duckdb::ffi::duckdb_connection);
// SAFETY: used only under PARSER's mutex.
unsafe impl Send for ParserConn {}
static PARSER: Mutex<Option<ParserConn>> = Mutex::new(None);

/// Open the parser connection. Call only while `conn`'s database handle is
/// valid (the extension entrypoint). Without it every candidate declines.
pub(crate) fn init_parser(conn: &Connection) -> Result<(), String> {
    use duckdb::ffi;
    let mut guard = PARSER.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_some() {
        return Ok(());
    }
    let mut con: ffi::duckdb_connection = std::ptr::null_mut();
    let rc = unsafe { ffi::duckdb_connect(conn.raw_database(), &mut con) };
    if rc != ffi::DuckDBSuccess || con.is_null() {
        return Err("parser connection failed".into());
    }
    *guard = Some(ParserConn(con));
    Ok(())
}

/// The parameter types DuckDB infers for `sql` (one statement), prepared on
/// the parser connection: duckdb-rs exposes neither a session connection's
/// handle nor a statement's parameter types. The rewriter pushes down only
/// statements whose tables are all `<hana alias>.<schema>.<table>`, which bind
/// alike on every connection of the database (the session's temporary tables
/// are excluded separately). Errors never carry DuckDB's message (it can quote
/// the statement).
fn parser_param_types(sql: &str) -> Result<Vec<u32>, String> {
    use duckdb::ffi;
    let c_sql = std::ffi::CString::new(sql).map_err(|_| "statement contains NUL".to_string())?;
    let guard = PARSER.lock().unwrap_or_else(|e| e.into_inner());
    let con = guard.as_ref().map(|c| c.0).ok_or_else(|| "no parser connection".to_string())?;
    let mut prepared: ffi::duckdb_prepared_statement = std::ptr::null_mut();
    let rc = unsafe { ffi::duckdb_prepare(con, c_sql.as_ptr(), &mut prepared) };
    let types = if rc == ffi::DuckDBSuccess && !prepared.is_null() {
        let n = unsafe { ffi::duckdb_nparams(prepared) };
        Ok((1..=n).map(|i| param_type_code(unsafe { ffi::duckdb_param_type(prepared, i) } as u32)).collect())
    } else {
        Err("prepare failed".to_string())
    };
    unsafe { ffi::duckdb_destroy_prepare(&mut prepared) };
    types
}

fn parser_statement_count(sql: &str) -> Result<usize, String> {
    use duckdb::ffi;
    let c_sql = std::ffi::CString::new(sql).map_err(|_| "statement contains NUL".to_string())?;
    let guard = PARSER.lock().unwrap_or_else(|e| e.into_inner());
    let con = guard.as_ref().map(|c| c.0).ok_or_else(|| "no parser connection".to_string())?;
    let mut extracted: ffi::duckdb_extracted_statements = std::ptr::null_mut();
    let n = unsafe { ffi::duckdb_extract_statements(con, c_sql.as_ptr(), &mut extracted) };
    unsafe { ffi::duckdb_destroy_extracted(&mut extracted) };
    Ok(n as usize)
}

// ---------------------------------------------------------------------------
// trex_hana_pushdown_stats()
// ---------------------------------------------------------------------------

pub(crate) mod stats_vtab {
    use super::{mode, rewriter, Mode, STATS};
    use duckdb::core::{DataChunkHandle, Inserter, LogicalTypeHandle, LogicalTypeId};
    use duckdb::vtab::{BindInfo, InitInfo, TableFunctionInfo, VTab};
    use std::sync::atomic::{AtomicBool, Ordering};

    pub struct StatsInit {
        done: AtomicBool,
    }

    /// `SELECT * FROM trex_hana_pushdown_stats()`: one row with the process-wide
    /// counters, the mode and whether the rewriter is loaded.
    pub struct StatsVTab;

    impl VTab for StatsVTab {
        type InitData = StatsInit;
        type BindData = ();

        fn bind(bind: &BindInfo) -> Result<(), Box<dyn std::error::Error>> {
            for name in ["pushed", "declined", "fell_back", "failed"] {
                bind.add_result_column(name, LogicalTypeHandle::from(LogicalTypeId::Bigint));
            }
            bind.add_result_column("mode", LogicalTypeHandle::from(LogicalTypeId::Varchar));
            bind.add_result_column("rewriter_loaded", LogicalTypeHandle::from(LogicalTypeId::Boolean));
            Ok(())
        }

        fn init(_: &InitInfo) -> Result<StatsInit, Box<dyn std::error::Error>> {
            Ok(StatsInit { done: AtomicBool::new(false) })
        }

        fn func(
            func: &TableFunctionInfo<Self>,
            output: &mut DataChunkHandle,
        ) -> Result<(), Box<dyn std::error::Error>> {
            if func.get_init_data().done.swap(true, Ordering::Relaxed) {
                output.set_len(0);
                return Ok(());
            }
            let counters = [
                STATS.pushed.load(Ordering::Relaxed),
                STATS.declined.load(Ordering::Relaxed),
                STATS.fell_back.load(Ordering::Relaxed),
                STATS.failed.load(Ordering::Relaxed),
            ];
            for (i, value) in counters.iter().enumerate() {
                let mut v = output.flat_vector(i);
                unsafe { v.as_mut_slice::<i64>()[0] = *value as i64 };
            }
            let mode_name = match mode() {
                Mode::Off => "off",
                Mode::On => "on",
                Mode::Strict => "strict",
            };
            output.flat_vector(4).insert(0, mode_name);
            let mut loaded = output.flat_vector(5);
            unsafe { loaded.as_mut_slice::<bool>()[0] = rewriter().is_some() };
            output.set_len(1);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    // --- fake rewriter: extern "C" functions, state per test thread ---

    thread_local! {
        static REWRITE_CALLS: Cell<usize> = const { Cell::new(0) };
        static FREE_CALLS: Cell<usize> = const { Cell::new(0) };
        static NEXT: RefCell<Option<(i32, String, String, usize, String)>> = const { RefCell::new(None) };
        static CLASS: Cell<i32> = const { Cell::new(1) };
        static CLASSIFY_CALLS: Cell<usize> = const { Cell::new(0) };
    }

    thread_local! {
        static RELEASED: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };
        /// What the last rewrite call was given: session, type codes and values.
        static OFFERED: RefCell<Option<(u64, Vec<u32>, Vec<String>)>> = const { RefCell::new(None) };
        /// The token the next rewrite returns.
        static TOKEN: Cell<u64> = const { Cell::new(0) };
        static RELEASED_PARAMS: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };
    }

    unsafe extern "C" fn fake_release_params(token: u64) -> i32 {
        RELEASED_PARAMS.with(|r| r.borrow_mut().push(token));
        1
    }

    fn released_params() -> Vec<u64> {
        RELEASED_PARAMS.with(|r| r.borrow().clone())
    }

    unsafe extern "C" fn fake_release(session_id: u64) -> usize {
        RELEASED.with(|r| r.borrow_mut().push(session_id));
        1
    }

    unsafe extern "C" fn fake_classify(_sql: *const u8, _len: usize) -> i32 {
        CLASSIFY_CALLS.with(|c| c.set(c.get() + 1));
        CLASS.with(|c| c.get())
    }

    /// The next statements classify as `class` (0 no HANA, 1 HANA, 2 unqualified).
    fn classify_as(class: i32) {
        CLASS.with(|c| c.set(class));
    }

    fn leak(s: &str) -> (*mut u8, usize) {
        let b = s.as_bytes().to_vec().into_boxed_slice();
        let len = b.len();
        (Box::into_raw(b) as *mut u8, len)
    }

    unsafe extern "C" fn fake_rewrite(
        _sql: *const u8,
        _len: usize,
        session_id: u64,
        params: *const TrexHanaParam,
        params_len: usize,
        out: *mut TrexHanaPushdown,
    ) -> i32 {
        REWRITE_CALLS.with(|c| c.set(c.get() + 1));
        let params: &[TrexHanaParam] = if params_len == 0 { &[] } else { std::slice::from_raw_parts(params, params_len) };
        let types = params.iter().map(|p| p.type_code).collect();
        let values = params
            .iter()
            .map(|p| {
                assert_eq!(p.is_null, 0);
                String::from_utf8(std::slice::from_raw_parts(p.value_ptr, p.value_len).to_vec()).unwrap()
            })
            .collect();
        OFFERED.with(|o| *o.borrow_mut() = Some((session_id, types, values)));
        let (rc, alias, hana_sql, columns, reason) =
            NEXT.with(|n| n.borrow().clone()).expect("fake rewriter not primed");
        let out = &mut *out;
        (out.alias_ptr, out.alias_len) = leak(&alias);
        (out.hana_sql_ptr, out.hana_sql_len) = leak(&hana_sql);
        out.columns = columns;
        (out.reason_ptr, out.reason_len) = leak(&reason);
        if rc == 1 {
            out.params_token = TOKEN.with(|t| t.get());
        }
        rc
    }

    unsafe extern "C" fn fake_free(out: *mut TrexHanaPushdown) {
        FREE_CALLS.with(|c| c.set(c.get() + 1));
        let out = &mut *out;
        for (p, l) in [
            (out.alias_ptr, out.alias_len),
            (out.hana_sql_ptr, out.hana_sql_len),
            (out.reason_ptr, out.reason_len),
        ] {
            if !p.is_null() {
                drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(p, l)));
            }
        }
        *out = TrexHanaPushdown::empty();
    }

    fn prime(rc: i32, alias: &str, hana_sql: &str, columns: usize, reason: &str) -> Rewriter {
        NEXT.with(|n| *n.borrow_mut() = Some((rc, alias.into(), hana_sql.into(), columns, reason.into())));
        REWRITE_CALLS.with(|c| c.set(0));
        FREE_CALLS.with(|c| c.set(0));
        CLASSIFY_CALLS.with(|c| c.set(0));
        OFFERED.with(|o| *o.borrow_mut() = None);
        TOKEN.with(|t| t.set(0));
        RELEASED_PARAMS.with(|r| r.borrow_mut().clear());
        classify_as(1);
        Rewriter::new(fake_rewrite, fake_free, fake_classify, fake_release, fake_release_params)
    }

    fn rewrite_calls() -> usize {
        REWRITE_CALLS.with(|c| c.get())
    }

    // --- fake session: records the statements it runs ---

    struct Fake {
        ran: RefCell<Vec<String>>,
        attached: bool,
        temps: Vec<String>,
        described: Result<Vec<DescribedColumn>, String>,
        wrapper_fails: bool,
        usable: bool,
        statements: usize,
        in_transaction: bool,
        described_called: Cell<bool>,
        /// The values DESCRIBE ran with.
        described_with: RefCell<Vec<String>>,
        hana: Result<HanaAttached, String>,
        hana_attached_calls: Cell<usize>,
        types: Result<Vec<u32>, String>,
        /// The parameter values each `run` was given.
        ran_with: RefCell<Vec<Vec<String>>>,
    }

    impl Fake {
        fn new() -> Self {
            Fake {
                ran: RefCell::new(Vec::new()),
                attached: true,
                temps: Vec::new(),
                described: Ok(vec![
                    DescribedColumn { name: "n".into(), data_type: "BIGINT".into() },
                    DescribedColumn { name: "name".into(), data_type: "VARCHAR".into() },
                ]),
                wrapper_fails: false,
                usable: true,
                statements: 1,
                in_transaction: false,
                described_called: Cell::new(false),
                described_with: RefCell::new(Vec::new()),
                hana: Ok(HanaAttached { any: true, by_default: false }),
                hana_attached_calls: Cell::new(0),
                types: Ok(Vec::new()),
                ran_with: RefCell::new(Vec::new()),
            }
        }
        fn ran(&self) -> Vec<String> {
            self.ran.borrow().clone()
        }
    }

    impl Session for Fake {
        type Output = String;
        fn run(&self, sql: &str, params: &[String]) -> Result<String, String> {
            self.ran.borrow_mut().push(sql.to_string());
            self.ran_with.borrow_mut().push(params.to_vec());
            if self.wrapper_fails && sql.contains("trex_hana_scan_attached") {
                return Err("HANA error".into());
            }
            Ok(sql.to_string())
        }
        fn describe(&self, _sql: &str, params: &[String]) -> Result<Vec<DescribedColumn>, String> {
            self.described_called.set(true);
            *self.described_with.borrow_mut() = params.to_vec();
            self.described.clone()
        }
        fn param_types(&self, _sql: &str) -> Result<Vec<u32>, String> {
            self.types.clone()
        }
        fn statement_count(&self, _sql: &str) -> Result<usize, String> {
            Ok(self.statements)
        }
        fn in_explicit_transaction(&self) -> bool {
            self.in_transaction
        }
        fn alias_attached(&self, _alias: &str) -> Result<bool, String> {
            Ok(self.attached)
        }
        fn hana_attached(&self) -> Result<HanaAttached, String> {
            self.hana_attached_calls.set(self.hana_attached_calls.get() + 1);
            self.hana.clone()
        }
        fn temp_relations(&self) -> Result<Vec<String>, String> {
            Ok(self.temps.clone())
        }
        fn usable(&self) -> bool {
            self.usable
        }
    }

    const SQL: &str = "SELECT count(*) AS n, name FROM h.cdm.person GROUP BY name";

    fn run(mode: Mode, rw: Option<Rewriter>, s: &Fake, params: &[String], stats: &Stats) -> Result<String, String> {
        execute(mode, rw, stats, s, 7, SQL, params)
    }

    #[test]
    fn off_mode_never_calls_rewriter() {
        let rw = prime(1, "h", "SELECT 1 AS \"c1\" FROM DUMMY", 2, "");
        let s = Fake::new();
        let stats = Stats::new();
        assert_eq!(run(Mode::Off, Some(rw), &s, &[], &stats), Ok(SQL.to_string()));
        assert_eq!(rewrite_calls(), 0);
        assert_eq!(s.ran(), vec![SQL.to_string()]);
        assert_eq!(stats.declined.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn mode_values() {
        // Unset or blank: on.
        assert_eq!(parse_mode(None), (Mode::On, true));
        assert_eq!(parse_mode(Some("")), (Mode::On, true));
        assert_eq!(parse_mode(Some("  ")), (Mode::On, true));
        // Each accepted value, in any case and with surrounding blanks.
        for (raw, mode) in [
            ("on", Mode::On),
            (" ON ", Mode::On),
            ("On", Mode::On),
            ("off", Mode::Off),
            (" Off ", Mode::Off),
            ("OFF", Mode::Off),
            ("strict", Mode::Strict),
            ("STRICT", Mode::Strict),
            (" Strict ", Mode::Strict),
        ] {
            assert_eq!(parse_mode(Some(raw)), (mode, true), "{raw:?}");
        }
        // Anything else: off, and not recognised (warned about once).
        for raw in ["yes", "true", "1", "0", "false", "no", "onn", "stric", "on,strict"] {
            assert_eq!(parse_mode(Some(raw)), (Mode::Off, false), "{raw:?}");
        }
    }

    #[test]
    fn parameters_are_offered_with_their_types_and_values() {
        let params = vec!["42".to_string(), "Ann".to_string()];
        let rw = prime(1, "h", "SELECT CAST(? AS INTEGER) AS \"c1\", CAST(? AS NVARCHAR(5000)) AS \"c2\" FROM DUMMY", 2, "");
        TOKEN.with(|t| t.set(77));
        let s = Fake { types: Ok(vec![4, 1]), ..Fake::new() };
        let stats = Stats::new();
        let out = run(Mode::Strict, Some(rw), &s, &params, &stats).unwrap();
        // The values reach the rewriter (and DESCRIBE), never the wrapper's text.
        assert_eq!(OFFERED.with(|o| o.borrow().clone()), Some((7, vec![4, 1], params.clone())));
        assert_eq!(*s.described_with.borrow(), params);
        assert!(out.ends_with("session_id => '7', params => '77')"), "{out}");
        assert!(!out.contains("Ann") && !out.contains("42"), "{out}");
        assert_eq!(s.ran_with.borrow().clone(), vec![Vec::<String>::new()]);
        assert_eq!(stats.pushed.load(Ordering::Relaxed), 1);
        // The kept values are released after the run.
        assert_eq!(released_params(), vec![77]);
    }

    #[test]
    fn kept_parameters_are_released_whatever_runs() {
        let params = vec!["1".to_string()];
        let primed = || {
            let rw = prime(1, "h", "SELECT CAST(? AS INTEGER) AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
            TOKEN.with(|t| t.set(5));
            rw
        };
        // A pool check declines after the rewrite.
        let stats = Stats::new();
        let rw = primed();
        let s = Fake { types: Ok(vec![4]), attached: false, ..Fake::new() };
        assert_eq!(run(Mode::On, Some(rw), &s, &params, &stats), Ok(SQL.to_string()));
        assert_eq!(released_params(), vec![5]);
        assert_eq!(s.ran_with.borrow().clone(), vec![params.clone()], "the original runs with its values");
        // The pushed statement fails and the original runs.
        let rw = primed();
        let s = Fake { types: Ok(vec![4]), wrapper_fails: true, ..Fake::new() };
        assert_eq!(run(Mode::On, Some(rw), &s, &params, &stats), Ok(SQL.to_string()));
        assert_eq!(released_params(), vec![5]);
        assert_eq!(stats.fell_back.load(Ordering::Relaxed), 1);
        // Nothing kept, nothing released.
        let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
        let s = Fake::new();
        assert!(run(Mode::Strict, Some(rw), &s, &[], &stats).is_ok());
        assert!(released_params().is_empty());
    }

    #[test]
    fn values_not_admitted_run_on_duckdb_and_count_as_declined() {
        let params = vec!["İstanbul".to_string()];
        let stats = Stats::new();
        let rw = prime(0, "h", "", 0, "parameter value not admitted");
        let s = Fake { types: Ok(vec![1]), ..Fake::new() };
        assert_eq!(run(Mode::On, Some(rw), &s, &params, &stats), Ok(SQL.to_string()));
        assert_eq!(s.ran_with.borrow().clone(), vec![params.clone()]);
        assert_eq!(stats.declined.load(Ordering::Relaxed), 1);
        assert_eq!(stats.pushed.load(Ordering::Relaxed), 0);
        let s = Fake { types: Ok(vec![1]), ..Fake::new() };
        let err = run(Mode::Strict, Some(rw), &s, &params, &stats).unwrap_err();
        assert_eq!(err, "HANA pushdown declined: parameter value not admitted");
        assert!(!err.contains("stanbul"));
        assert!(s.ran().is_empty());
        assert_eq!(stats.declined.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn parameter_types_must_be_read() {
        let params = vec!["1".to_string(), "2".to_string()];
        let stats = Stats::new();
        for (types, reason) in [
            (Err("prepare failed".to_string()), "parameter types could not be read"),
            (Ok(vec![4]), "parameter count differs from the statement's"),
        ] {
            let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
            let s = Fake { types, ..Fake::new() };
            assert_eq!(run(Mode::Strict, Some(rw), &s, &params, &stats), Err(format!("HANA pushdown declined: {reason}")));
            assert_eq!(rewrite_calls(), 0);
        }
        // Without parameters the types are not read.
        let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
        let s = Fake { types: Err("never asked".to_string()), ..Fake::new() };
        assert!(run(Mode::Strict, Some(rw), &s, &[], &stats).is_ok());
    }

    #[test]
    fn parameter_type_codes() {
        use duckdb::ffi;
        assert_eq!(param_type_code(ffi::DUCKDB_TYPE_DUCKDB_TYPE_VARCHAR), 1);
        assert_eq!(param_type_code(ffi::DUCKDB_TYPE_DUCKDB_TYPE_TINYINT), 2);
        assert_eq!(param_type_code(ffi::DUCKDB_TYPE_DUCKDB_TYPE_SMALLINT), 3);
        assert_eq!(param_type_code(ffi::DUCKDB_TYPE_DUCKDB_TYPE_INTEGER), 4);
        assert_eq!(param_type_code(ffi::DUCKDB_TYPE_DUCKDB_TYPE_BIGINT), 5);
        for other in [
            ffi::DUCKDB_TYPE_DUCKDB_TYPE_INVALID,
            ffi::DUCKDB_TYPE_DUCKDB_TYPE_HUGEINT,
            ffi::DUCKDB_TYPE_DUCKDB_TYPE_UINTEGER,
            ffi::DUCKDB_TYPE_DUCKDB_TYPE_DOUBLE,
            ffi::DUCKDB_TYPE_DUCKDB_TYPE_DATE,
        ] {
            assert_eq!(param_type_code(other), 0);
        }
    }

    #[test]
    fn wrapper_casts_to_described_schema() {
        let described = vec![
            DescribedColumn { name: "n".into(), data_type: "BIGINT".into() },
            DescribedColumn { name: "it's \"x\"".into(), data_type: "DECIMAL(18,3)".into() },
        ];
        let sql = wrapper_sql("h'1", "SELECT COUNT(*) AS \"c1\", 'a' AS \"c2\" FROM \"S\".\"T\"", 42, 0, &described);
        assert_eq!(
            sql,
            "SELECT CAST(\"c1\" AS BIGINT) AS \"n\", CAST(\"c2\" AS DECIMAL(18,3)) AS \"it's \"\"x\"\"\" \
             FROM trex_hana_scan_attached('h''1', 'SELECT COUNT(*) AS \"c1\", ''a'' AS \"c2\" FROM \"S\".\"T\"', \
             session_id => '42')"
        );
    }

    #[test]
    fn rewritten_statement_runs_the_wrapper() {
        let rw = prime(1, "h", "SELECT COUNT(*) AS \"c1\", \"NAME\" AS \"c2\" FROM \"CDM\".\"PERSON\" GROUP BY \"NAME\"", 2, "");
        let s = Fake::new();
        let stats = Stats::new();
        let out = run(Mode::Strict, Some(rw), &s, &[], &stats).unwrap();
        assert!(out.starts_with("SELECT CAST(\"c1\" AS BIGINT) AS \"n\", CAST(\"c2\" AS VARCHAR) AS \"name\" FROM trex_hana_scan_attached('h', "));
        assert!(out.ends_with("session_id => '7')"));
        assert_eq!(s.ran().len(), 1);
        assert_eq!(stats.pushed.load(Ordering::Relaxed), 1);
        assert_eq!(rewrite_calls(), 1);
        assert_eq!(FREE_CALLS.with(|c| c.get()), 1);
    }

    #[test]
    fn decline_runs_original_on_and_errors_strict() {
        let stats = Stats::new();
        let rw = prime(0, "", "", 0, "QUALIFY is not supported");
        let s = Fake::new();
        assert_eq!(run(Mode::On, Some(rw), &s, &[], &stats), Ok(SQL.to_string()));
        assert_eq!(FREE_CALLS.with(|c| c.get()), 1, "free runs after a decline too");
        let s = Fake::new();
        assert_eq!(
            run(Mode::Strict, Some(rw), &s, &[], &stats),
            Err("HANA pushdown declined: QUALIFY is not supported".to_string())
        );
        assert!(s.ran().is_empty());
        assert_eq!(stats.declined.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn statements_naming_no_hana_table_pass_uncounted() {
        // Ruling T: not a candidate in any mode, strict included, and not counted.
        for mode in [Mode::On, Mode::Strict] {
            let stats = Stats::new();
            let params = vec!["1".to_string()];
            for (class, hana, params) in [
                // `SELECT 1`, `SELECT trex_hana_evict_session('…')`, `memory.main.t`, with or without parameters.
                (0, Ok(HanaAttached { any: true, by_default: true }), &[][..]),
                (0, Ok(HanaAttached { any: true, by_default: true }), &params[..]),
                // One- or two-part names while neither the default database nor the search path is HANA.
                (2, Ok(HanaAttached { any: true, by_default: false }), &[][..]),
            ] {
                let rw = prime(1, "h", "SELECT 1 AS \"c1\" FROM DUMMY", 1, "");
                classify_as(class);
                let s = Fake { hana, statements: 2, in_transaction: true, ..Fake::new() };
                assert_eq!(execute(mode, Some(rw), &stats, &s, 1, SQL, params), Ok(SQL.to_string()));
                assert_eq!(s.ran(), vec![SQL.to_string()]);
                assert_eq!(rewrite_calls(), 0);
                assert!(!s.described_called.get());
            }
            // No rewriter and no HANA catalog attached.
            let s = Fake { hana: Ok(HanaAttached { any: false, by_default: false }), ..Fake::new() };
            assert_eq!(execute(mode, None, &stats, &s, 1, SQL, &[]), Ok(SQL.to_string()));
            for counter in [&stats.pushed, &stats.declined, &stats.fell_back, &stats.failed] {
                assert_eq!(counter.load(Ordering::Relaxed), 0, "{mode:?}");
            }
        }
    }

    #[test]
    fn statements_that_may_name_a_hana_table_are_candidates() {
        // Unqualified names under a HANA default database or search path, or a failed check.
        for hana in [Ok(HanaAttached { any: true, by_default: true }), Err("catalog query failed".to_string())] {
            let stats = Stats::new();
            let rw = prime(0, "", "", 0, "DuckDB table unknown to HANA");
            classify_as(2);
            let s = Fake { hana, ..Fake::new() };
            assert_eq!(
                execute(Mode::Strict, Some(rw), &stats, &s, 1, SQL, &[]),
                Err("HANA pushdown declined: DuckDB table unknown to HANA".to_string())
            );
            assert_eq!(rewrite_calls(), 1);
            assert_eq!(stats.declined.load(Ordering::Relaxed), 1);
        }
        // A name qualified with a HANA alias does not need the session check.
        let stats = Stats::new();
        let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
        let s = Fake { hana: Err("never asked".to_string()), ..Fake::new() };
        assert!(execute(Mode::Strict, Some(rw), &stats, &s, 1, SQL, &[]).is_ok());
        assert_eq!(CLASSIFY_CALLS.with(|c| c.get()), 1);
        assert_eq!(stats.pushed.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn search_path_entries_name_their_catalog() {
        assert_eq!(search_path_catalogs(""), Vec::<String>::new());
        assert_eq!(search_path_catalogs("h.cdm, main"), vec!["h", "main"]);
        assert_eq!(search_path_catalogs("\"My.Db\".\"cdm\",x"), vec!["My.Db", "x"]);
    }

    #[test]
    fn statement_is_bound_before_it_is_offered() {
        // The rewriter resolves names to what the engine bound, so DESCRIBE runs first.
        let stats = Stats::new();
        let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
        let s = Fake { described: Err("Binder Error".into()), ..Fake::new() };
        assert_eq!(
            execute(Mode::Strict, Some(rw), &stats, &s, 1, SQL, &[]),
            Err("HANA pushdown declined: DESCRIBE failed".to_string())
        );
        assert_eq!(rewrite_calls(), 0);
        let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
        let s = Fake::new();
        assert!(execute(Mode::Strict, Some(rw), &stats, &s, 1, SQL, &[]).is_ok());
        assert!(s.described_called.get());
        assert_eq!(rewrite_calls(), 1);
    }

    #[test]
    fn missing_rewriter_declines() {
        // `on` without hana_scan's rewriter: not a candidate, nothing counted,
        // and no catalog query on the statement's path.
        let stats = Stats::new();
        let s = Fake::new();
        assert_eq!(run(Mode::On, None, &s, &[], &stats), Ok(SQL.to_string()));
        assert_eq!(s.ran(), vec![SQL.to_string()]);
        assert_eq!(s.hana_attached_calls.get(), 0);
        assert!(!s.described_called.get());
        for counter in [&stats.pushed, &stats.declined, &stats.fell_back, &stats.failed] {
            assert_eq!(counter.load(Ordering::Relaxed), 0);
        }
        // `strict` (tests only) stays conservative while a HANA catalog is attached.
        let s = Fake::new();
        assert!(run(Mode::Strict, None, &s, &[], &stats).is_err());
        assert_eq!(s.hana_attached_calls.get(), 1);
        assert_eq!(stats.declined.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn no_hana_statements_query_no_catalog() {
        // hana_scan loaded but no HANA catalog attached: classify says NoHana
        // (its registry is empty), and the pool asks the session nothing.
        for mode in [Mode::On, Mode::Strict] {
            let stats = Stats::new();
            let rw = prime(1, "h", "SELECT 1 AS \"c1\" FROM DUMMY", 2, "");
            classify_as(0);
            let s = Fake::new();
            assert_eq!(run(mode, Some(rw), &s, &[], &stats), Ok(SQL.to_string()));
            assert_eq!(s.hana_attached_calls.get(), 0, "{mode:?}");
            assert!(!s.described_called.get());
            assert_eq!(rewrite_calls(), 0);
            assert_eq!(stats.declined.load(Ordering::Relaxed), 0);
        }
    }

    #[test]
    fn rewriter_needs_the_same_abi_version() {
        let rw = prime(1, "h", "SELECT 1 AS \"c1\" FROM DUMMY", 1, "");
        assert!(matches!(check_abi(Some(ABI_VERSION), rw), Lookup::Found(_)));
        assert!(matches!(check_abi(Some(ABI_VERSION + 1), rw), Lookup::Mismatch(Some(v)) if v == ABI_VERSION + 1));
        assert!(matches!(check_abi(None, rw), Lookup::Mismatch(None)));
    }

    #[test]
    fn destroyed_sessions_release_their_hana_connections() {
        // Without a rewriter nothing was pushed, so there is nothing to release.
        assert_eq!(release_session_with(None, 7), 0);
        let rw = prime(1, "h", "SELECT 1 AS \"c1\" FROM DUMMY", 1, "");
        RELEASED.with(|r| r.borrow_mut().clear());
        assert_eq!(release_session_with(Some(rw), 7), 1);
        assert_eq!(release_session_with(Some(rw), 8), 1);
        assert_eq!(RELEASED.with(|r| r.borrow().clone()), vec![7, 8]);
    }

    #[test]
    fn rewriter_lookup_runs_at_most_once_per_ttl() {
        let ttl = NEGATIVE_LOOKUP_TTL.as_millis() as u64;
        let due = AtomicU64::new(0);
        assert!(lookup_due(&due, 1_000));
        // Within the TTL every caller skips the lookup.
        assert!(!lookup_due(&due, 1_000));
        assert!(!lookup_due(&due, 1_000 + ttl - 1));
        // After it, exactly one caller looks up again.
        assert!(lookup_due(&due, 1_000 + ttl));
        assert!(!lookup_due(&due, 1_000 + ttl));
        // Many threads at once: one lookup.
        let due = std::sync::Arc::new(AtomicU64::new(0));
        let winners: usize = (0..16)
            .map(|_| {
                let due = due.clone();
                std::thread::spawn(move || lookup_due(&due, 42) as usize)
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|h| h.join().unwrap())
            .sum();
        assert_eq!(winners, 1);
    }

    #[test]
    fn rewriter_miss_is_cheap() {
        // In the unit test binary hana_scan is not loaded: after the first
        // miss, a lookup is skipped (no dlsym, no /proc scan) until the TTL.
        if rewriter().is_some() {
            return;
        }
        let calls = 100_000;
        let before = LOOKUPS.load(Ordering::Relaxed);
        let start = Instant::now();
        for _ in 0..calls {
            assert!(rewriter().is_none());
        }
        let lookups = LOOKUPS.load(Ordering::Relaxed) - before;
        // At most one lookup per started TTL, however slow the runner: not one per call.
        let ttls = start.elapsed().as_millis() as u64 / NEGATIVE_LOOKUP_TTL.as_millis() as u64;
        assert!(lookups <= 1 + ttls, "{lookups} lookups for {calls} calls");
    }

    #[test]
    fn pool_checks_decline() {
        let stats = Stats::new();
        let cases: Vec<(Fake, &str)> = vec![
            (Fake { attached: false, ..Fake::new() }, "alias is not attached"),
            (Fake { temps: vec!["PERSON".into()], ..Fake::new() }, "statement may name a temporary table"),
            (Fake { described: Err("Binder Error".into()), ..Fake::new() }, "DESCRIBE failed"),
            (Fake { described: Ok(vec![]), ..Fake::new() }, "DESCRIBE returned no columns"),
            (
                Fake { described: Ok(vec![DescribedColumn { name: "n".into(), data_type: "BIGINT".into() }]), ..Fake::new() },
                "rewritten column count differs from DESCRIBE",
            ),
        ];
        for (s, reason) in cases {
            let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
            assert_eq!(run(Mode::Strict, Some(rw), &s, &[], &stats), Err(format!("HANA pushdown declined: {reason}")));
            assert!(s.ran().is_empty(), "{reason}");
        }
        // A temp table whose name only appears inside another word does not decline.
        let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
        let s = Fake { temps: vec!["pers".into()], ..Fake::new() };
        assert!(run(Mode::Strict, Some(rw), &s, &[], &stats).is_ok());
    }

    #[test]
    fn failed_pushdown_falls_back_on_and_errors_strict() {
        let stats = Stats::new();
        let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
        let s = Fake { wrapper_fails: true, ..Fake::new() };
        assert_eq!(run(Mode::On, Some(rw), &s, &[], &stats), Ok(SQL.to_string()));
        assert_eq!(s.ran().len(), 2);
        assert_eq!(stats.fell_back.load(Ordering::Relaxed), 1);

        let s = Fake { wrapper_fails: true, ..Fake::new() };
        assert_eq!(run(Mode::Strict, Some(rw), &s, &[], &stats), Err("HANA error".to_string()));
        assert_eq!(s.ran().len(), 1);

        // An aborted transaction cannot run the original: return the error.
        let s = Fake { wrapper_fails: true, usable: false, ..Fake::new() };
        assert_eq!(run(Mode::On, Some(rw), &s, &[], &stats), Err("HANA error".to_string()));
        assert_eq!(stats.failed.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn multi_statement_declines_before_describe() {
        let stats = Stats::new();
        for (n, mode, expected) in [
            (2, Mode::On, Ok(SQL.to_string())),
            (0, Mode::Strict, Err("HANA pushdown declined: not exactly one statement".to_string())),
        ] {
            let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
            let s = Fake { statements: n, ..Fake::new() };
            assert_eq!(run(mode, Some(rw), &s, &[], &stats), expected);
            assert!(!s.described_called.get(), "DESCRIBE must not run on {n} statements");
            assert_eq!(rewrite_calls(), 0);
            // `on` runs the original exactly once.
            assert_eq!(s.ran().len(), usize::from(mode == Mode::On));
        }
    }

    #[test]
    fn explicit_transaction_declines() {
        let stats = Stats::new();
        let rw = prime(1, "h", "SELECT 1 AS \"c1\", 2 AS \"c2\" FROM DUMMY", 2, "");
        let s = Fake { in_transaction: true, wrapper_fails: true, ..Fake::new() };
        assert_eq!(run(Mode::On, Some(rw), &s, &[], &stats), Ok(SQL.to_string()));
        assert_eq!(s.ran(), vec![SQL.to_string()], "the wrapper never runs inside a transaction");
        assert!(!s.described_called.get());
        assert_eq!(stats.declined.load(Ordering::Relaxed), 1);
        let s = Fake { in_transaction: true, ..Fake::new() };
        assert_eq!(
            run(Mode::Strict, Some(rw), &s, &[], &stats),
            Err("HANA pushdown declined: explicit transaction".to_string())
        );
    }

    #[test]
    fn non_queries_are_not_offered() {
        let stats = Stats::new();
        let rw = prime(1, "h", "SELECT 1 AS \"c1\" FROM DUMMY", 1, "");
        for sql in ["INSERT INTO t VALUES (1)", "SET x = 1", "BEGIN", "DESCRIBE SELECT 1", "EXPLAIN SELECT 1"] {
            let s = Fake::new();
            assert_eq!(execute(Mode::Strict, Some(rw), &stats, &s, 1, sql, &[]), Ok(sql.to_string()));
        }
        assert_eq!(rewrite_calls(), 0);
        assert_eq!(stats.declined.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn candidates_are_queries() {
        for sql in ["SELECT 1", "  select 1", "WITH a AS (SELECT 1) SELECT * FROM a", "FROM t", "((SELECT 1))",
                    "-- c\nSELECT 1", "/* c */ select 1",
                    "WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a",
                    "WITH \"update\" AS (SELECT 'insert' AS x) SELECT * FROM \"update\""] {
            assert!(is_candidate(sql), "{sql}");
        }
        for sql in ["", "INSERT INTO t SELECT 1", "-- only a comment", "/* open", "SELECTX 1", "UPDATE t SET a = 1",
                    "WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a",
                    "with a as (select 1), b as (select ')' x) delete from t where x in (select * from a)",
                    "WITH a AS (SELECT 1) UPDATE t SET x = 1", "WITH a AS (SELECT 1) /* c */ MERGE INTO t USING a ON true"] {
            assert!(!is_candidate(sql), "{sql}");
        }
    }

    #[test]
    fn temp_names_match_conservatively() {
        let t = |names: &[&str]| names.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(names_temp_relation("SELECT * FROM person", &t(&["PERSON"])));
        assert!(names_temp_relation("SELECT * FROM main.\"Person\" p", &t(&["person"])));
        assert!(names_temp_relation("SELECT * FROM temp.main.x", &t(&["x"])));
        assert!(names_temp_relation("SELECT * FROM \"my tbl\"", &t(&["My Tbl"])));
        assert!(names_temp_relation("SELECT * FROM \"a\"\"b\"", &t(&["a\"b"])));
        assert!(!names_temp_relation("SELECT * FROM h.cdm.person", &t(&["pers", "person_x"])));
        assert!(!names_temp_relation("SELECT * FROM h.cdm.person", &[]));
    }

    #[test]
    fn statement_hash_is_stable_and_hides_text() {
        let h = statement_hash("SELECT 'secret'");
        assert_eq!(h, statement_hash("SELECT 'secret'"));
        assert_ne!(h, statement_hash("SELECT 'secret2'"));
        assert_eq!(h.len(), 16);
        assert!(!h.contains("secret"));
    }
}
