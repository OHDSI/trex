//! One implementation for DuckDB scalars and the synchronous Trex runtime op.
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlrender_core::{bindings, Engine, Options, ParamType, TranslateError};
use std::collections::BTreeMap;

#[derive(Debug, Serialize)]
pub struct Failure {
    kind: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    construct: Option<String>,
}

impl Failure {
    pub fn new(kind: &'static str, message: &str) -> Self {
        Self {
            kind,
            message: message.into(),
            construct: None,
        }
    }
}

impl From<TranslateError> for Failure {
    fn from(error: TranslateError) -> Self {
        let kind = match &error {
            TranslateError::UnknownDialect(_) => "UnknownDialect",
            TranslateError::UnsupportedDialect(_) => "UnsupportedDialect",
            TranslateError::InvalidSessionId(_) => "InvalidSessionId",
            TranslateError::MultipleStatements(_) => "MultipleStatements",
            TranslateError::Parse { .. } => "Parse",
            TranslateError::Engine(_) => "Engine",
            TranslateError::Unsupported { .. } => "Unsupported",
            _ => "Other",
        };
        let mut failure = Self::new(kind, &error.to_string());
        if let TranslateError::Unsupported { construct, .. } = error {
            failure.construct = Some(construct);
        }
        failure
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Settings {
    temp_emulation_schema: Option<String>,
    session_id: Option<String>,
    schema_placeholders: BTreeMap<String, String>,
    param_style: Option<String>,
    param_types: Vec<String>,
}

fn translate(sql: &str, source: &str, target: &str, options: &str) -> Result<String, Failure> {
    let settings: Settings = serde_json::from_str(options)
        .map_err(|_| Failure::new("InvalidOption", "Invalid translation options"))?;
    let mut opts = bindings::options(settings.temp_emulation_schema, settings.session_id);
    for (key, value) in settings.schema_placeholders {
        opts = opts.with_schema_placeholder(key, value);
    }
    if let Some(style) = settings.param_style {
        opts = opts.with_param_style(match style.as_str() {
            "question" => sqlrender_core::ParamStyle::Question,
            "dollar" => sqlrender_core::ParamStyle::Dollar,
            _ => return Err(Failure::new("InvalidOption", "Invalid paramStyle")),
        });
    }
    let mut types = Vec::new();
    for name in settings.param_types {
        types.push(match name.as_str() {
            "text" => ParamType::Text,
            "number" => ParamType::Number,
            "date" => ParamType::Date,
            "timestamp" => ParamType::Timestamp,
            "binary" => ParamType::Binary,
            _ => return Err(Failure::new("InvalidOption", "Invalid paramTypes")),
        });
    }
    opts = opts.with_param_types(types);
    let from = Engine::lookup(source)?;
    if matches!(from, Engine::Hana | Engine::SqlServer) {
        return Ok(sqlrender_core::translate_from(sql, source, target, &opts)?);
    }
    Ok(sqlrender_core::translate_between(
        sql,
        from,
        Engine::lookup(target)?,
        &Options::preserving(opts),
    )?
    .joined())
}

pub const FUNCTIONS: [(&str, usize); 6] = [
    ("translate", 4),
    ("render", 2),
    ("split", 1),
    ("dialects", 0),
    ("capabilities", 2),
    ("version", 0),
];

pub fn invoke(operation: &str, args: &[String]) -> Result<String, Failure> {
    let invalid = || Failure::new("InvalidOption", "Invalid SQLRender arguments");
    let other = |message: String| Failure::new("Other", &message);
    match (operation, args) {
        ("translate", [sql, source, target, options]) => translate(sql, source, target, options),
        ("render", [sql, parameters]) => {
            let params: BTreeMap<String, String> =
                serde_json::from_str(parameters).map_err(|_| invalid())?;
            let (names, values): (Vec<_>, Vec<_>) = params.into_iter().unzip();
            bindings::render(sql, &names, &values).map_err(other)
        }
        ("split", [sql]) => Ok(json!(bindings::split(sql).map_err(other)?).to_string()),
        ("dialects", []) => Ok(json!(sqlrender_core::supported_dialects()
            .iter()
            .map(Engine::name)
            .collect::<Vec<_>>())
        .to_string()),
        ("capabilities", [from, to]) => {
            let caps = sqlrender_core::capabilities(Engine::lookup(from)?, Engine::lookup(to)?);
            // Catalog-dependent Exact pushdown stays in hana_scan.
            let preserving = match caps.preserving {
                sqlrender_core::engine::Support::Verified => "Verified",
                sqlrender_core::engine::Support::Polyglot => "Polyglot",
                sqlrender_core::engine::Support::No => "No",
            };
            Ok(json!({
                "compatible": caps.compatible,
                "preserving": preserving,
                "exact": caps.exact,
            })
            .to_string())
        }
        ("version", []) => Ok(env!("SQLRENDER_REV").into()),
        _ => Err(invalid()),
    }
}
