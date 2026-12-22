//! Parameter values of a pushed-down statement (`$n` of type VARCHAR or an integer type).
//!
//! The pool hands each execution's values to [`crate::hana_rewrite`] together with the statement. When the translated
//! statement admits them, they are kept here under a token until the pool has run the statement, and the pushed
//! statement's scan (`trex_hana_scan_attached(…, params => '<token>')`) binds them to the HANA statement's `?`, in the
//! order the translator lists them (a repeated `$n` binds once per `?`). The values never enter SQL text, logs or
//! errors: the types below print only their kind.

use std::collections::HashMap;
use std::fmt;
use std::hash::{BuildHasher, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use hdbconnect::{HdbValue, ParameterDescriptors, TypeId};
use sqlrender_core::{DuckDbParamType, ParamValue};

/// One value bound to a `?` of a pushed statement.
#[derive(Clone, PartialEq, Eq)]
pub(crate) enum Bound {
    Null,
    Text(String),
    Integer(i64),
}

impl fmt::Debug for Bound {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Bound::Null => f.write_str("Null"),
            Bound::Text(_) => f.write_str("Text(<redacted>)"),
            Bound::Integer(_) => f.write_str("Integer(<redacted>)"),
        }
    }
}

/// The values of one execution of a pushed statement, one per `?` of `query`, and what they were registered for.
pub(crate) struct BoundParams {
    pub session_id: u64,
    pub alias: String,
    pub query: String,
    pub values: Vec<Bound>,
}

impl fmt::Debug for BoundParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BoundParams").field("session_id", &self.session_id).field("values", &self.values.len()).finish()
    }
}

/// The ABI's type codes (`TrexHanaParam::type_code`), as the pool reads them from DuckDB.
pub(crate) fn param_type(code: u32) -> DuckDbParamType {
    match code {
        1 => DuckDbParamType::Varchar,
        2 => DuckDbParamType::TinyInt,
        3 => DuckDbParamType::SmallInt,
        4 => DuckDbParamType::Integer,
        5 => DuckDbParamType::BigInt,
        _ => DuckDbParamType::Other,
    }
}

/// An execution's value of one parameter: `None` for SQL NULL, else the text DuckDB binds (the pool binds every
/// value as a string, which DuckDB casts to the parameter's type).
pub(crate) type RawValue<'a> = Option<&'a str>;

/// The value DuckDB binds for `raw` of type `param_type`, or `None` when it cannot be told exactly (then the
/// execution is not admitted). Text is taken as is, unless it holds a NUL character. An integer must be written as
/// Rust writes an `i64` (an optional `-`, digits, no leading zero): DuckDB reads such text as that number, and any
/// other spelling it accepts (`+1`, `01`, ` 1`, `1.0`, `1e0`, `1_0`) runs on DuckDB.
pub(crate) fn duckdb_value(param_type: DuckDbParamType, raw: RawValue<'_>) -> Option<ParamValue<'_>> {
    let Some(text) = raw else { return Some(ParamValue::Null) };
    match param_type {
        DuckDbParamType::Varchar => (!text.contains('\0')).then_some(ParamValue::Text(text)),
        DuckDbParamType::TinyInt | DuckDbParamType::SmallInt | DuckDbParamType::Integer | DuckDbParamType::BigInt => {
            let number: i64 = text.parse().ok()?;
            (number.to_string() == text).then_some(ParamValue::Integer(number))
        }
        DuckDbParamType::Other => None,
    }
}

/// The value to bind for `value`.
pub(crate) fn bound(value: ParamValue<'_>) -> Bound {
    match value {
        ParamValue::Null => Bound::Null,
        ParamValue::Text(text) => Bound::Text(text.to_owned()),
        ParamValue::Integer(number) => Bound::Integer(number),
    }
}

/// `values` as HANA values for the input parameters `descriptors` describes: text as a string, an integer as the
/// declared integer type (INTEGER or BIGINT), NULL as a NULL of the parameter's type. `Err` names the mismatch, never a value.
pub(crate) fn hdb_values(values: &[Bound], descriptors: &ParameterDescriptors) -> Result<Vec<HdbValue<'static>>, String> {
    let types: Vec<TypeId> = descriptors.iter_in().map(|descriptor| descriptor.type_id()).collect();
    if types.len() != values.len() {
        return Err(format!("HANA statement has {} parameters, {} values were bound", types.len(), values.len()));
    }
    values
        .iter()
        .zip(types)
        .enumerate()
        .map(|(index, (value, type_id))| {
            let mismatch = || format!("parameter {} of HANA type {type_id:?} cannot take the bound value", index + 1);
            Ok(match (value, type_id) {
                (Bound::Null, _) => HdbValue::NULL,
                (Bound::Text(text), TypeId::NVARCHAR | TypeId::VARCHAR | TypeId::NSTRING | TypeId::STRING) => {
                    HdbValue::STRING(text.clone())
                }
                (Bound::Integer(number), TypeId::BIGINT) => HdbValue::BIGINT(*number),
                (Bound::Integer(number), TypeId::INT) => HdbValue::INT(i32::try_from(*number).map_err(|_| mismatch())?),
                // No SMALLINT or TINYINT arm: the translator writes every integer parameter as CAST(? AS INTEGER)
                // (TINYINT, SMALLINT, INTEGER) or CAST(? AS BIGINT), so HANA describes it as INT or BIGINT. Any
                // other descriptor is a mismatch, which fails the pushed statement (`on` then runs it on DuckDB).
                _ => return Err(mismatch()),
            })
        })
        .collect()
}

/// A HANA error, without its text: with parameters the text may quote a value. The server's error code remains.
pub(crate) fn withheld(error: &hdbconnect::HdbError) -> String {
    match error.server_error() {
        Some(server) => format!("HANA error {}", server.code()),
        None => "HANA client error".to_owned(),
    }
}

/// Runs `query` on `connection` with `values` bound to its `?`, in order. Returns the rows and the statement, which
/// must outlive them. Errors carry HANA's error code, never its text.
pub(crate) fn run(
    connection: &hdbconnect::Connection,
    query: &str,
    values: &[Bound],
) -> Result<(hdbconnect::ResultSet, hdbconnect::PreparedStatement), String> {
    let mut statement =
        connection.prepare(query).map_err(|e| format!("Query prepare failed: {}", withheld(&e)))?;
    let bound = hdb_values(values, &statement.parameter_descriptors())?;
    let rows = statement
        .execute_row(bound)
        .and_then(|response| response.into_result_set())
        .map_err(|e| format!("Query execution failed: {}", withheld(&e)))?;
    Ok((rows, statement))
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

static REGISTRY: OnceLock<Mutex<HashMap<u64, Arc<BoundParams>>>> = OnceLock::new();
static COUNTER: AtomicU64 = AtomicU64::new(1);

fn registry() -> std::sync::MutexGuard<'static, HashMap<u64, Arc<BoundParams>>> {
    REGISTRY.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// A token no other registration has, and that another session cannot guess: a counter mixed with the process's
/// random hash keys. Never 0, which means "no parameters".
fn new_token() -> u64 {
    static KEYS: OnceLock<std::collections::hash_map::RandomState> = OnceLock::new();
    let mut hasher = KEYS.get_or_init(Default::default).build_hasher();
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    hasher.finish().max(1)
}

/// Keeps `params` until [`release`]; returns their token.
pub(crate) fn register(params: BoundParams) -> u64 {
    let params = Arc::new(params);
    let mut registry = registry();
    loop {
        let token = new_token();
        if let std::collections::hash_map::Entry::Vacant(entry) = registry.entry(token) {
            entry.insert(params);
            return token;
        }
    }
}

/// The values registered under `token` for running `query` on the database attached as `alias` in session
/// `session_id`; `None` when there are none, or when they were registered for another statement or session.
pub(crate) fn lookup(token: u64, session_id: u64, alias: &str, query: &str) -> Option<Arc<BoundParams>> {
    let params = registry().get(&token)?.clone();
    (params.session_id == session_id && params.alias.eq_ignore_ascii_case(alias) && params.query == query).then_some(params)
}

/// Drops the values registered under `token`; returns whether there were any.
pub(crate) fn release(token: u64) -> bool {
    registry().remove(&token).is_some()
}

/// Parses the scan's `params` argument: `None` for none (empty), `Err` for anything but a token.
pub(crate) fn parse_token(raw: &str) -> Result<Option<u64>, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    match raw.parse::<u64>() {
        Ok(token) if token != 0 => Ok(Some(token)),
        _ => Err("params must be a pushdown parameter token".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integers_are_admitted_only_as_rust_writes_them() {
        for (text, expected) in [("0", Some(0)), ("-7", Some(-7)), ("9223372036854775807", Some(i64::MAX))] {
            assert_eq!(duckdb_value(DuckDbParamType::Integer, Some(text)), expected.map(ParamValue::Integer), "{text}");
        }
        for text in ["+1", "01", " 1", "1 ", "1.0", "1e0", "1_0", "-0", "", "x", "9223372036854775808"] {
            assert_eq!(duckdb_value(DuckDbParamType::BigInt, Some(text)), None, "{text:?}");
        }
        assert_eq!(duckdb_value(DuckDbParamType::SmallInt, None), Some(ParamValue::Null));
    }

    #[test]
    fn text_is_taken_as_is() {
        assert_eq!(duckdb_value(DuckDbParamType::Varchar, Some(" İ ")), Some(ParamValue::Text(" İ ")));
        assert_eq!(duckdb_value(DuckDbParamType::Varchar, Some("")), Some(ParamValue::Text("")));
        assert_eq!(duckdb_value(DuckDbParamType::Varchar, Some("a\0b")), None);
        assert_eq!(duckdb_value(DuckDbParamType::Other, Some("1")), None);
    }

    #[test]
    fn type_codes() {
        assert_eq!(param_type(1), DuckDbParamType::Varchar);
        assert_eq!(param_type(2), DuckDbParamType::TinyInt);
        assert_eq!(param_type(3), DuckDbParamType::SmallInt);
        assert_eq!(param_type(4), DuckDbParamType::Integer);
        assert_eq!(param_type(5), DuckDbParamType::BigInt);
        assert_eq!(param_type(0), DuckDbParamType::Other);
        assert_eq!(param_type(99), DuckDbParamType::Other);
    }

    #[test]
    fn values_are_redacted_in_debug() {
        let params = BoundParams {
            session_id: 3,
            alias: "h".into(),
            query: "SELECT 1 FROM DUMMY".into(),
            values: vec![Bound::Text("secret-text".into()), Bound::Integer(4242), Bound::Null],
        };
        let printed = format!("{params:?} {:?}", params.values);
        assert!(!printed.contains("secret") && !printed.contains("4242") && !printed.contains("SELECT"), "{printed}");
    }

    #[test]
    fn registry_hands_values_only_to_their_statement() {
        let query = "SELECT CAST(? AS INTEGER) AS \"c1\" FROM DUMMY";
        let token = register(BoundParams { session_id: 9, alias: "H".into(), query: query.into(), values: vec![Bound::Integer(1)] });
        assert_ne!(token, 0);
        assert!(lookup(token, 9, "h", query).is_some());
        assert!(lookup(token, 8, "h", query).is_none(), "another session");
        assert!(lookup(token, 9, "g", query).is_none(), "another database");
        assert!(lookup(token, 9, "h", "SELECT 2 FROM DUMMY").is_none(), "another statement");
        assert!(lookup(token.wrapping_add(1), 9, "h", query).is_none());
        assert!(release(token));
        assert!(!release(token));
        assert!(lookup(token, 9, "h", query).is_none());
    }

    #[test]
    fn tokens_parse() {
        assert_eq!(parse_token(""), Ok(None));
        assert_eq!(parse_token(" 42 "), Ok(Some(42)));
        assert!(parse_token("0").is_err());
        assert!(parse_token("x").is_err());
    }
}
