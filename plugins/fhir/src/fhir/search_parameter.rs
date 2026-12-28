use chrono::{DateTime, Duration, Months, NaiveDate, Utc};
use serde_json::Value;
use std::collections::HashMap;

use crate::fhir::resource_registry::ResourceRegistry;

#[derive(Debug, Clone)]
pub struct SearchParamDef {
    pub name: String,
    pub param_type: SearchParamType,
    pub expression: String,
    pub base: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SearchParamType {
    String,
    Token,
    Reference,
    Date,
    Quantity,
    Number,
    Uri,
    Composite,
    Special,
}

pub struct SearchParamRegistry {
    params: HashMap<(String, String), SearchParamDef>,
}

impl SearchParamRegistry {
    pub fn load_from_json(json_str: &str) -> Result<Self, String> {
        let bundle: Value =
            serde_json::from_str(json_str).map_err(|e| format!("Invalid JSON: {e}"))?;

        let entries = bundle
            .get("entry")
            .and_then(|v| v.as_array())
            .ok_or("Bundle missing 'entry' array")?;

        let mut params = HashMap::new();

        for entry in entries {
            let resource = match entry.get("resource") {
                Some(r) => r,
                None => continue,
            };

            let rt = resource
                .get("resourceType")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if rt != "SearchParameter" {
                continue;
            }

            let name = match resource.get("code").and_then(|v| v.as_str()) {
                Some(n) => n.to_string(),
                None => continue,
            };

            if name.starts_with('_') {
                continue;
            }

            let param_type = match resource.get("type").and_then(|v| v.as_str()) {
                Some("string") => SearchParamType::String,
                Some("token") => SearchParamType::Token,
                Some("reference") => SearchParamType::Reference,
                Some("date") => SearchParamType::Date,
                Some("quantity") => SearchParamType::Quantity,
                Some("number") => SearchParamType::Number,
                Some("uri") => SearchParamType::Uri,
                Some("composite") => SearchParamType::Composite,
                Some("special") => SearchParamType::Special,
                _ => continue,
            };

            let expression = resource
                .get("expression")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            if expression.is_empty() {
                continue;
            }

            let base: Vec<String> = resource
                .get("base")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();

            let def = SearchParamDef {
                name: name.clone(),
                param_type,
                expression,
                base: base.clone(),
            };

            for resource_type in &base {
                params.insert((resource_type.clone(), name.clone()), def.clone());
            }
        }

        Ok(Self { params })
    }

    pub fn get(&self, resource_type: &str, param_name: &str) -> Option<&SearchParamDef> {
        self.params.get(&(resource_type.to_string(), param_name.to_string()))
    }

    pub fn params_for_type(&self, resource_type: &str) -> Vec<&SearchParamDef> {
        self.params
            .iter()
            .filter(|((rt, _), _)| rt == resource_type)
            .map(|(_, def)| def)
            .collect()
    }
}

/// Splits off the name; a trailing `[]` marks a repeated parameter in some clients.
pub fn search_param_name(name: &str) -> &str {
    name.strip_suffix("[]").unwrap_or(name)
}

/// Parameters that shape the response but do not filter it.
const RESULT_PARAMS: [&str; 12] = [
    "_count", "_offset", "_sort", "_summary", "_elements", "_format", "_pretty", "_total",
    "_include", "_revinclude", "_contained", "_containedType",
];

/// Parameters defined on every resource type.
fn common_param(name: &str) -> Option<SearchParamDef> {
    let (param_type, expression) = match name {
        "_tag" => (SearchParamType::Token, "Resource.meta.tag"),
        "_security" => (SearchParamType::Token, "Resource.meta.security"),
        "_profile" => (SearchParamType::Uri, "Resource.meta.profile"),
        "_source" => (SearchParamType::Uri, "Resource.meta.source"),
        _ => return None,
    };
    Some(SearchParamDef {
        name: name.to_string(),
        param_type,
        expression: expression.to_string(),
        base: vec!["Resource".to_string()],
    })
}

/// Takes `(name, value)` pairs; a repeated name adds one more condition.
pub fn generate_search_sql<'a>(
    registry: &SearchParamRegistry,
    resource_registry: &ResourceRegistry,
    resource_type: &str,
    params: impl IntoIterator<Item = (&'a String, &'a String)>,
) -> Result<String, String> {
    let mut conditions = Vec::new();

    for (raw_name, raw_value) in params {
        let param_name = search_param_name(raw_name);
        let (base_name, modifier) = match param_name.split_once(':') {
            Some((base, modifier)) => (base, Some(modifier)),
            None => (param_name, None),
        };

        if RESULT_PARAMS.contains(&base_name) {
            continue;
        }

        if base_name == "_id" {
            check_modifier(base_name, SearchParamType::Token, modifier, resource_registry)?;
            let ids = raw_value
                .split(',')
                .map(|id| format!("'{}'", id.replace('\'', "''")))
                .collect::<Vec<_>>()
                .join(", ");
            let op = if modifier == Some("not") { "NOT IN" } else { "IN" };
            conditions.push(format!("_id {} ({})", op, ids));
            continue;
        }
        if base_name == "_lastUpdated" {
            check_modifier(base_name, SearchParamType::Date, modifier, resource_registry)?;
            conditions.push(generate_last_updated_condition(raw_value)?);
            continue;
        }

        let param_def = common_param(base_name)
            .or_else(|| registry.get(resource_type, base_name).cloned())
            .ok_or_else(|| format!("Unknown search parameter '{}' for {}", base_name, resource_type))?;
        check_modifier(base_name, param_def.param_type, modifier, resource_registry)?;

        let param_value = match modifier {
            Some(target) if param_def.param_type == SearchParamType::Reference && !raw_value.contains('/') => {
                format!("{}/{}", target, raw_value)
            }
            _ => raw_value.clone(),
        };

        let json_path = fhirpath_to_json_path(&param_def.expression, resource_type);

        let path_str = json_path.strip_prefix("$.").unwrap_or("");
        let segments: Vec<&str> = if path_str.is_empty() {
            Vec::new()
        } else {
            path_str.split('.').collect()
        };
        let array_indices = find_array_segments(resource_registry, resource_type, &segments);

        let condition = if array_indices.is_empty() {
            generate_condition("_raw", &json_path, &param_def, &param_value, modifier)?
        } else {
            build_array_condition(&segments, &array_indices, &param_def, &param_value, modifier)?
        };

        // `:not` also matches resources without the element, where the condition is NULL.
        conditions.push(if modifier == Some("not") {
            format!("NOT COALESCE(({}), false)", condition)
        } else {
            condition
        });
    }

    // Conditions can contain a bare OR: parenthesize each one before joining, callers wrap the whole.
    if conditions.len() == 1 {
        return Ok(conditions.remove(0));
    }
    Ok(conditions
        .iter()
        .map(|c| format!("({})", c))
        .collect::<Vec<_>>()
        .join(" AND "))
}

fn check_modifier(
    name: &str,
    param_type: SearchParamType,
    modifier: Option<&str>,
    resource_registry: &ResourceRegistry,
) -> Result<(), String> {
    let supported = match (param_type, modifier) {
        (_, None) => true,
        (SearchParamType::String, Some(m)) => m == "exact" || m == "contains",
        (SearchParamType::Token, Some(m)) => m == "not",
        (SearchParamType::Reference, Some(m)) => resource_registry.is_known_type(m),
        _ => false,
    };
    if supported {
        Ok(())
    } else {
        Err(format!(
            "Unsupported modifier ':{}' for search parameter '{}'",
            modifier.unwrap_or_default(),
            name
        ))
    }
}

/// Builds the condition for one parameter against the JSON column or alias `col`.
fn generate_condition(
    col: &str,
    json_path: &str,
    param_def: &SearchParamDef,
    value: &str,
    modifier: Option<&str>,
) -> Result<String, String> {
    match param_def.param_type {
        SearchParamType::String => generate_string_condition(col, json_path, value, modifier),
        SearchParamType::Token => generate_token_condition(col, json_path, value),
        SearchParamType::Reference => generate_reference_condition(col, json_path, value),
        SearchParamType::Date => generate_date_condition(col, json_path, value),
        SearchParamType::Number => generate_number_condition(col, json_path, value),
        SearchParamType::Quantity => generate_quantity_condition(col, json_path, value),
        SearchParamType::Uri => generate_uri_condition(col, json_path, value),
        SearchParamType::Composite | SearchParamType::Special => {
            Err(format!("Unsupported search parameter '{}'", param_def.name))
        }
    }
}

/// Picks the `|` alternative for `resource_type`; params shared across types list one per type.
fn select_alternative<'a>(expression: &'a str, resource_type: &str) -> &'a str {
    let alternatives: Vec<&str> = expression
        .split('|')
        .map(|a| {
            let a = a.trim();
            match a.strip_prefix('(').and_then(|x| x.strip_suffix(')')) {
                Some(inner) => inner.trim(),
                None => a,
            }
        })
        .collect();
    let prefix = format!("{}.", resource_type);
    alternatives
        .iter()
        .find(|a| a.starts_with(&prefix) || **a == resource_type)
        .or_else(|| alternatives.iter().find(|a| a.starts_with("Resource.")))
        .copied()
        .unwrap_or_else(|| alternatives.first().copied().unwrap_or(expression))
}

fn fhirpath_to_json_path(expression: &str, resource_type: &str) -> String {
    let expr = select_alternative(expression, resource_type);

    let path = if let Some(rest) = expr.strip_prefix(resource_type) {
        rest.trim_start_matches('.')
    } else if let Some(rest) = expr.strip_prefix("Resource.") {
        rest
    } else {
        expr
    };

    let clean_path = path
        .split('.')
        .filter(|segment| {
            !segment.starts_with("where(")
                && !segment.starts_with("as(")
                && !segment.starts_with("ofType(")
                && !segment.starts_with("resolve(")
                && !segment.is_empty()
        })
        .collect::<Vec<_>>()
        .join(".");

    if clean_path.is_empty() {
        return "$".to_string();
    }

    format!("$.{}", clean_path)
}

/// Returns indices of `segments` that correspond to array elements.
fn find_array_segments(
    resource_registry: &ResourceRegistry,
    resource_type: &str,
    segments: &[&str],
) -> Vec<usize> {
    let definitions = match resource_registry.definitions() {
        Some(d) => d,
        None => return Vec::new(),
    };

    let resource_def = match definitions.get_resource(resource_type) {
        Some(d) => d,
        None => return Vec::new(),
    };

    let mut result = Vec::new();
    let mut current_elements = &resource_def.elements;

    for (i, segment) in segments.iter().enumerate() {
        let elem = match current_elements.iter().find(|e| e.name == *segment) {
            Some(e) => e,
            None => break,
        };

        if elem.is_array {
            result.push(i);
        }

        if !elem.children.is_empty() {
            current_elements = &elem.children;
        } else if let Some(type_name) = elem.type_codes.first() {
            if let Some(type_def) = definitions.get_type(type_name) {
                current_elements = &type_def.elements;
            } else {
                break;
            }
        } else {
            break;
        }
    }

    result
}

/// Build nested `EXISTS(... json_each(...))` for each array segment in the path.
fn build_array_condition(
    segments: &[&str],
    array_indices: &[usize],
    param_def: &SearchParamDef,
    value: &str,
    modifier: Option<&str>,
) -> Result<String, String> {
    let last_array_idx = *array_indices.last().unwrap();
    let inner_segments = &segments[last_array_idx + 1..];
    let inner_json_path = if inner_segments.is_empty() {
        "$".to_string()
    } else {
        format!("$.{}", inner_segments.join("."))
    };

    let innermost = format!("_arr{}.value", array_indices.len() - 1);
    let mut result = generate_condition(&innermost, &inner_json_path, param_def, value, modifier)?;
    for (depth, &arr_idx) in array_indices.iter().enumerate().rev() {
        let alias = format!("_arr{}", depth);

        let path_start = if depth == 0 {
            0
        } else {
            array_indices[depth - 1] + 1
        };
        let path_segments = &segments[path_start..=arr_idx];
        let json_path = format!("$.{}", path_segments.join("."));

        let base = if depth == 0 {
            "_raw".to_string()
        } else {
            format!("_arr{}.value", depth - 1)
        };

        result = format!(
            "EXISTS (SELECT 1 FROM json_each(json_extract({}, '{}')) AS {} WHERE {})",
            base, json_path, alias, result
        );
    }

    Ok(result)
}

fn generate_string_condition(
    col: &str,
    json_path: &str,
    value: &str,
    modifier: Option<&str>,
) -> Result<String, String> {
    let escaped_value = value.replace('\'', "''");

    match modifier {
        Some("exact") => Ok(format!(
            "json_extract_string({col}, '{}') = '{}'",
            json_path, escaped_value
        )),
        Some("contains") => Ok(format!(
            "LOWER(json_extract_string({col}, '{}')) LIKE '%{}%'",
            json_path,
            escaped_value.to_lowercase()
        )),
        _ => {
            Ok(format!(
                "LOWER(json_extract_string({col}, '{}')) LIKE '{}%'",
                json_path,
                escaped_value.to_lowercase()
            ))
        }
    }
}

fn generate_token_condition(col: &str, json_path: &str, value: &str) -> Result<String, String> {
    let escaped_value = value.replace('\'', "''");

    if let Some(pos) = escaped_value.find('|') {
        let system = &escaped_value[..pos];
        let code = &escaped_value[pos + 1..];

        if system.is_empty() {
            Ok(format!(
                "json_extract_string({col}, '{}.code') = '{}' OR \
                 EXISTS (SELECT 1 FROM json_each(json_extract({col}, '{}.coding')) AS c WHERE json_extract_string(c.value, '$.code') = '{}')",
                json_path, code, json_path, code
            ))
        } else if code.is_empty() {
            Ok(format!(
                "json_extract_string({col}, '{}.system') = '{}' OR \
                 EXISTS (SELECT 1 FROM json_each(json_extract({col}, '{}.coding')) AS c WHERE json_extract_string(c.value, '$.system') = '{}')",
                json_path, system, json_path, system
            ))
        } else {
            Ok(format!(
                "(json_extract_string({col}, '{path}.system') = '{sys}' AND json_extract_string({col}, '{path}.code') = '{code}') OR \
                 EXISTS (SELECT 1 FROM json_each(json_extract({col}, '{path}.coding')) AS c WHERE json_extract_string(c.value, '$.system') = '{sys}' AND json_extract_string(c.value, '$.code') = '{code}')",
                path = json_path, sys = system, code = code
            ))
        }
    } else {
        Ok(format!(
            "json_extract_string({col}, '{}.code') = '{}' OR \
             json_extract_string({col}, '{}') = '{}' OR \
             EXISTS (SELECT 1 FROM json_each(json_extract({col}, '{}.coding')) AS c WHERE json_extract_string(c.value, '$.code') = '{}')",
            json_path, escaped_value, json_path, escaped_value, json_path, escaped_value
        ))
    }
}

fn generate_reference_condition(col: &str, json_path: &str, value: &str) -> Result<String, String> {
    let escaped_value = value.replace('\'', "''");

    Ok(format!(
        "json_extract_string({col}, '{}.reference') = '{}' OR \
         json_extract_string({col}, '{}.reference') LIKE '%/{}'",
        json_path, escaped_value, json_path, escaped_value
    ))
}

fn generate_date_condition(col: &str, json_path: &str, value: &str) -> Result<String, String> {
    let (prefix, date_value) = parse_prefix(value);
    let escaped_date = date_value.replace('\'', "''");

    let field = format!("json_extract_string({col}, '{}')", json_path);

    match prefix {
        "eq" | "" => Ok(format!("{} = '{}'", field, escaped_date)),
        "ne" => Ok(format!("{} != '{}'", field, escaped_date)),
        "lt" | "eb" => Ok(format!("{} < '{}'", field, escaped_date)),
        "gt" | "sa" => Ok(format!("{} > '{}'", field, escaped_date)),
        "ge" => Ok(format!("{} >= '{}'", field, escaped_date)),
        "le" => Ok(format!("{} <= '{}'", field, escaped_date)),
        _ => Err(format!("Unknown date prefix: {}", prefix)),
    }
}

fn generate_number_condition(col: &str, json_path: &str, value: &str) -> Result<String, String> {
    let (prefix, num_value) = parse_prefix(value);

    let parsed: f64 = num_value
        .parse()
        .ok()
        .filter(|n: &f64| n.is_finite())
        .ok_or_else(|| format!("Invalid numeric value: {}", num_value))?;

    let field = format!("CAST(json_extract_string({col}, '{}') AS DOUBLE)", json_path);

    match prefix {
        "eq" | "" => Ok(format!("{} = {}", field, parsed)),
        "ne" => Ok(format!("{} != {}", field, parsed)),
        "lt" => Ok(format!("{} < {}", field, parsed)),
        "gt" => Ok(format!("{} > {}", field, parsed)),
        "ge" => Ok(format!("{} >= {}", field, parsed)),
        "le" => Ok(format!("{} <= {}", field, parsed)),
        _ => Err(format!("Unknown number prefix: {}", prefix)),
    }
}

fn generate_quantity_condition(col: &str, json_path: &str, value: &str) -> Result<String, String> {
    let (prefix, rest) = parse_prefix(value);
    let parts: Vec<&str> = rest.splitn(3, '|').collect();

    let parsed: f64 = parts[0]
        .parse()
        .ok()
        .filter(|n: &f64| n.is_finite())
        .ok_or_else(|| format!("Invalid numeric quantity value: {}", parts[0]))?;
    let field = format!(
        "CAST(json_extract_string({col}, '{}.value') AS DOUBLE)",
        json_path
    );

    let num_condition = match prefix {
        "eq" | "" => format!("{} = {}", field, parsed),
        "ne" => format!("{} != {}", field, parsed),
        "lt" => format!("{} < {}", field, parsed),
        "gt" => format!("{} > {}", field, parsed),
        "ge" => format!("{} >= {}", field, parsed),
        "le" => format!("{} <= {}", field, parsed),
        _ => return Err(format!("Unknown quantity prefix: {}", prefix)),
    };

    if parts.len() >= 3 {
        let system = parts[1].replace('\'', "''");
        let code = parts[2].replace('\'', "''");
        Ok(format!(
            "({} AND json_extract_string({col}, '{}.system') = '{}' AND json_extract_string({col}, '{}.code') = '{}')",
            num_condition, json_path, system, json_path, code
        ))
    } else if parts.len() == 2 {
        let code = parts[1].replace('\'', "''");
        Ok(format!(
            "({} AND (json_extract_string({col}, '{}.code') = '{}' OR json_extract_string({col}, '{}.unit') = '{}'))",
            num_condition, json_path, code, json_path, code
        ))
    } else {
        Ok(num_condition)
    }
}

fn generate_last_updated_condition(value: &str) -> Result<String, String> {
    let (prefix, date_value) = parse_prefix(value);
    let (start, end) = parse_date_range(date_value)
        .map(|(start, end)| (sql_timestamp(start), sql_timestamp(end)))
        .ok_or_else(|| format!("Invalid date value: {}", date_value))?;
    // Older rows can lack meta.lastUpdated; the column holds the write time.
    let field =
        "COALESCE(TRY_CAST(json_extract_string(_raw, '$.meta.lastUpdated') AS TIMESTAMP), _last_updated)";

    match prefix {
        "eq" | "" => Ok(format!("{field} >= {start} AND {field} < {end}")),
        "ne" => Ok(format!("{field} < {start} OR {field} >= {end}")),
        "lt" | "eb" => Ok(format!("{field} < {start}")),
        "gt" | "sa" => Ok(format!("{field} >= {end}")),
        "ge" => Ok(format!("{field} >= {start}")),
        "le" => Ok(format!("{field} < {end}")),
        _ => Err(format!("Unknown date prefix: {}", prefix)),
    }
}

fn sql_timestamp(value: DateTime<Utc>) -> String {
    format!("TIMESTAMP '{}'", value.format("%Y-%m-%d %H:%M:%S%.3f"))
}

/// The UTC half-open range `[start, end)` covered by a FHIR date or dateTime of any precision.
fn parse_date_range(value: &str) -> Option<(DateTime<Utc>, DateTime<Utc>)> {
    let (date, time) = match value.split_once('T') {
        Some((date, time)) => (date, Some(time)),
        None => (value, None),
    };
    let full_date = match (date.len(), time) {
        (4, None) => format!("{}-01-01", date),
        (7, None) => format!("{}-01", date),
        (10, _) => date.to_string(),
        _ => return None,
    };

    let Some(time) = time else {
        let day = NaiveDate::parse_from_str(&full_date, "%Y-%m-%d").ok()?;
        let end = match date.len() {
            4 => day.checked_add_months(Months::new(12))?,
            7 => day.checked_add_months(Months::new(1))?,
            _ => day.succ_opt()?,
        };
        let midnight = |d: NaiveDate| Some(d.and_hms_opt(0, 0, 0)?.and_utc());
        return Some((midnight(day)?, midnight(end)?));
    };

    let zone_pos = time.find(['Z', '+', '-']).unwrap_or(time.len());
    let (clock, zone) = time.split_at(zone_pos);
    let (seconds, precision) = match clock.len() {
        5 => (":00", Duration::minutes(1)),
        8 => ("", Duration::seconds(1)),
        _ => ("", Duration::milliseconds(1)),
    };
    let zone = if zone.is_empty() { "Z" } else { zone };
    let start = DateTime::parse_from_rfc3339(&format!("{full_date}T{clock}{seconds}{zone}"))
        .ok()?
        .with_timezone(&Utc);
    Some((start, start.checked_add_signed(precision)?))
}

fn generate_uri_condition(col: &str, json_path: &str, value: &str) -> Result<String, String> {
    let escaped_value = value.replace('\'', "''");
    Ok(format!(
        "json_extract_string({col}, '{}') = '{}'",
        json_path, escaped_value
    ))
}

fn parse_prefix(value: &str) -> (&str, &str) {
    let prefixes = ["eq", "ne", "lt", "gt", "ge", "le", "sa", "eb", "ap"];
    for prefix in &prefixes {
        if value.starts_with(prefix) {
            let rest = &value[prefix.len()..];
            if rest.starts_with(|c: char| c.is_ascii_digit() || c == '-' || c == '+') {
                return (prefix, rest);
            }
        }
    }
    ("", value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_prefix() {
        assert_eq!(parse_prefix("2020-01-01"), ("", "2020-01-01"));
        assert_eq!(parse_prefix("ge2020-01-01"), ("ge", "2020-01-01"));
        assert_eq!(parse_prefix("lt100"), ("lt", "100"));
        assert_eq!(parse_prefix("exact"), ("", "exact")); // Not a prefix since 'a' follows
    }

    #[test]
    fn test_fhirpath_to_json_path() {
        assert_eq!(
            fhirpath_to_json_path("Patient.name.family", "Patient"),
            "$.name.family"
        );
        assert_eq!(
            fhirpath_to_json_path("Patient.birthDate", "Patient"),
            "$.birthDate"
        );
        assert_eq!(
            fhirpath_to_json_path("Observation.value.as(Quantity)", "Observation"),
            "$.value"
        );
        assert_eq!(
            fhirpath_to_json_path("Patient.name | Practitioner.name", "Patient"),
            "$.name"
        );
    }

    #[test]
    fn test_fhirpath_picks_alternative_for_resource_type() {
        let expr = "AllergyIntolerance.patient | CarePlan.subject.where(resolve() is Patient) | \
                    Observation.subject.where(resolve() is Patient) | ObservationDefinition.x";
        assert_eq!(fhirpath_to_json_path(expr, "Observation"), "$.subject");
        assert_eq!(fhirpath_to_json_path(expr, "AllergyIntolerance"), "$.patient");
        assert_eq!(fhirpath_to_json_path(expr, "ObservationDefinition"), "$.x");
        assert_eq!(
            fhirpath_to_json_path("Patient.name | Practitioner.name", "Practitioner"),
            "$.name"
        );
        assert_eq!(
            fhirpath_to_json_path("(Condition.onset as dateTime) | Observation.code", "Observation"),
            "$.code"
        );
    }

    #[test]
    fn test_string_condition() {
        let cond = generate_string_condition("_raw", "$.name.family", "Smith", None).unwrap();
        assert!(cond.contains("LIKE 'smith%'"));

        let cond = generate_string_condition("_raw", "$.name.family", "Smith", Some("exact")).unwrap();
        assert!(cond.contains("= 'Smith'"));

        let cond = generate_string_condition("_raw", "$.name.family", "mith", Some("contains")).unwrap();
        assert!(cond.contains("LIKE '%mith%'"));
    }

    #[test]
    fn test_token_condition_system_code() {
        let cond = generate_token_condition("_raw", "$.identifier", "http://example.com|12345").unwrap();
        assert!(cond.contains("http://example.com"));
        assert!(cond.contains("12345"));
    }

    #[test]
    fn test_token_condition_code_only() {
        let cond = generate_token_condition("_raw", "$.status", "active").unwrap();
        assert!(cond.contains("active"));
    }

    #[test]
    fn test_date_condition() {
        let cond = generate_date_condition("_raw", "$.birthDate", "ge2000-01-01").unwrap();
        assert!(cond.contains(">= '2000-01-01'"));

        let cond = generate_date_condition("_raw", "$.birthDate", "2020-06-15").unwrap();
        assert!(cond.contains("= '2020-06-15'"));
    }

    #[test]
    fn test_reference_condition() {
        let cond = generate_reference_condition("_raw", "$.subject", "Patient/123").unwrap();
        assert!(cond.contains("Patient/123"));
    }

    fn test_resource_registry() -> ResourceRegistry {
        use crate::fhir::structure_definition::DefinitionRegistry;

        let resources_json = serde_json::json!({
            "resourceType": "Bundle",
            "type": "collection",
            "entry": [{
                "resource": {
                    "resourceType": "StructureDefinition",
                    "name": "Patient",
                    "type": "Patient",
                    "kind": "resource",
                    "abstract": false,
                    "derivation": "specialization",
                    "snapshot": {
                        "element": [
                            {"path": "Patient", "min": 0, "max": "*"},
                            {"path": "Patient.name", "min": 0, "max": "*", "type": [{"code": "HumanName"}]},
                            {"path": "Patient.birthDate", "min": 0, "max": "1", "type": [{"code": "date"}]},
                            {"path": "Patient.gender", "min": 0, "max": "1", "type": [{"code": "code"}]},
                            {"path": "Patient.identifier", "min": 0, "max": "*", "type": [{"code": "Identifier"}]},
                            {"path": "Patient.contact", "min": 0, "max": "*", "type": [{"code": "BackboneElement"}]},
                            {"path": "Patient.contact.name", "min": 0, "max": "1", "type": [{"code": "HumanName"}]}
                        ]
                    }
                }
            }]
        });

        let types_json = serde_json::json!({
            "resourceType": "Bundle",
            "type": "collection",
            "entry": [{
                "resource": {
                    "resourceType": "StructureDefinition",
                    "name": "HumanName",
                    "type": "HumanName",
                    "kind": "complex-type",
                    "abstract": false,
                    "derivation": "specialization",
                    "snapshot": {
                        "element": [
                            {"path": "HumanName", "min": 0, "max": "*"},
                            {"path": "HumanName.family", "min": 0, "max": "1", "type": [{"code": "string"}]},
                            {"path": "HumanName.given", "min": 0, "max": "*", "type": [{"code": "string"}]}
                        ]
                    }
                }
            }]
        });

        let definitions = DefinitionRegistry::load_from_json(
            &resources_json.to_string(),
            &types_json.to_string(),
        )
        .unwrap();
        ResourceRegistry::with_definitions(definitions)
    }

    #[test]
    fn test_find_array_segments_name_family() {
        let registry = test_resource_registry();
        let segments = vec!["name", "family"];
        let result = find_array_segments(&registry, "Patient", &segments);
        assert_eq!(result, vec![0]); // "name" is array (0..*)
    }

    #[test]
    fn test_find_array_segments_no_arrays() {
        let registry = test_resource_registry();
        let segments = vec!["birthDate"];
        let result = find_array_segments(&registry, "Patient", &segments);
        assert_eq!(result, Vec::<usize>::new());
    }

    #[test]
    fn test_build_array_condition_string() {
        let segments = vec!["name", "family"];
        let array_indices = vec![0];
        let result = build_array_condition(
            &segments,
            &array_indices,
            &SearchParamDef {
                name: "family".to_string(),
                param_type: SearchParamType::String,
                expression: String::new(),
                base: Vec::new(),
            },
            "smith",
            None,
        )
        .unwrap();
        assert!(result.contains("json_each"));
        assert!(result.contains("_arr0.value"));
        assert!(result.contains("$.family"));
        assert!(result.contains("smith%"));
        assert!(result.starts_with("EXISTS"));
    }

    #[test]
    fn test_array_condition_fallback_no_definitions() {
        let registry = ResourceRegistry::new();
        let segments = vec!["name", "family"];
        let result = find_array_segments(&registry, "Patient", &segments);
        assert_eq!(result, Vec::<usize>::new());
    }

    fn patient_sql(params: &[(&str, &str)]) -> Result<String, String> {
        type_sql("Patient", params)
    }

    fn type_sql(resource_type: &str, params: &[(&str, &str)]) -> Result<String, String> {
        static DEFAULTS: std::sync::OnceLock<(SearchParamRegistry, ResourceRegistry)> = std::sync::OnceLock::new();
        let (search, types) = DEFAULTS.get_or_init(|| {
            let types = crate::fhir_server::load_default_definitions().unwrap();
            (crate::fhir_server::load_search_parameters().unwrap(), ResourceRegistry::with_definitions(types))
        });
        let params: Vec<(String, String)> =
            params.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        generate_search_sql(search, types, resource_type, params.iter().map(|(k, v)| (k, v)))
    }

    #[test]
    fn combined_conditions_are_parenthesized() {
        let gender = patient_sql(&[("gender", "male")]).unwrap();
        let organization = patient_sql(&[("organization", "org1")]).unwrap();
        assert_eq!(
            patient_sql(&[("gender", "male"), ("organization", "org1")]).unwrap(),
            format!("({}) AND ({})", gender, organization)
        );
    }

    #[test]
    fn repeated_parameters_are_combined_with_and() {
        let expected = "(json_extract_string(_raw, '$.birthDate') >= '1980-01-01') AND \
                        (json_extract_string(_raw, '$.birthDate') < '1990-01-01')";
        for name in ["birthdate", "birthdate[]"] {
            assert_eq!(
                patient_sql(&[(name, "ge1980-01-01"), (name, "lt1990-01-01")]).unwrap(),
                expected
            );
        }
    }

    #[test]
    fn id_matches_the_id_column() {
        assert_eq!(patient_sql(&[("_id", "p1,o'2")]).unwrap(), "_id IN ('p1', 'o''2')");
        assert_eq!(patient_sql(&[("_id:not", "p1")]).unwrap(), "_id NOT IN ('p1')");
    }

    #[test]
    fn last_updated_compares_against_the_period_the_value_covers() {
        let range = |v: &str| {
            parse_date_range(v).map(|(a, b)| (sql_timestamp(a), sql_timestamp(b)))
        };
        let ts = |a: &str, b: &str| Some((format!("TIMESTAMP '{a}'"), format!("TIMESTAMP '{b}'")));
        assert_eq!(range("2024"), ts("2024-01-01 00:00:00.000", "2025-01-01 00:00:00.000"));
        assert_eq!(range("2024-12"), ts("2024-12-01 00:00:00.000", "2025-01-01 00:00:00.000"));
        assert_eq!(range("2024-02-29"), ts("2024-02-29 00:00:00.000", "2024-03-01 00:00:00.000"));
        assert_eq!(
            range("2024-01-01T01:30:00+02:00"),
            ts("2023-12-31 23:30:00.000", "2023-12-31 23:30:01.000")
        );
        assert_eq!(range("2024-01-01T00:00Z"), ts("2024-01-01 00:00:00.000", "2024-01-01 00:01:00.000"));
        assert_eq!(
            range("2024-01-01T00:00:00.5"),
            ts("2024-01-01 00:00:00.500", "2024-01-01 00:00:00.501")
        );
        for bad in ["2024-02-30", "2024-13", "yesterday", "2024-01-01T25:00:00Z", "2024'", ""] {
            assert!(patient_sql(&[("_lastUpdated", bad)]).unwrap_err().contains("Invalid date value"));
        }

        let sql = patient_sql(&[("_lastUpdated", "gt2024")]).unwrap();
        assert!(sql.ends_with(">= TIMESTAMP '2025-01-01 00:00:00.000'"), "{sql}");
    }

    #[test]
    fn meta_parameters_search_the_meta_element() {
        assert!(patient_sql(&[("_tag", "http://x|t1")]).unwrap().contains("json_extract(_raw, '$.meta.tag')"));
        assert!(patient_sql(&[("_security", "R")]).unwrap().contains("json_extract(_raw, '$.meta.security')"));
        assert!(patient_sql(&[("_profile", "http://x/p")]).unwrap().contains("json_extract(_raw, '$.meta.profile')"));
    }

    #[test]
    fn result_parameters_do_not_filter_and_other_unsupported_ones_fail() {
        let params: Vec<(&str, &str)> = RESULT_PARAMS.iter().map(|p| (*p, "x")).collect();
        assert_eq!(patient_sql(&params).unwrap(), "");
        for name in ["_text", "_content", "_has:Observation:patient:code", "_list", "_filter"] {
            assert!(patient_sql(&[(name, "x")]).unwrap_err().contains("Unknown search parameter"));
        }
        assert!(type_sql("Observation", &[("code-value-quantity", "x")])
            .unwrap_err()
            .contains("Unsupported search parameter"));
    }

    #[test]
    fn modifiers() {
        let gender = patient_sql(&[("gender", "male")]).unwrap();
        assert_eq!(
            patient_sql(&[("gender:not", "male")]).unwrap(),
            format!("NOT COALESCE(({}), false)", gender)
        );
        assert_eq!(
            patient_sql(&[("organization:Organization", "o1")]).unwrap(),
            patient_sql(&[("organization", "Organization/o1")]).unwrap()
        );
        for name in ["gender:text", "gender:missing", "family:not", "birthdate:exact", "organization:identifier"] {
            assert!(patient_sql(&[(name, "x")]).unwrap_err().contains("Unsupported modifier"));
        }
    }

    #[test]
    fn a_value_that_contains_a_column_name_is_kept_as_is() {
        assert!(patient_sql(&[("family", "a_raw")]).unwrap().contains("LIKE 'a_raw%'"));
    }

    #[test]
    fn numbers_must_be_finite() {
        for bad in ["inf", "NaN", "5abc", ""] {
            assert!(type_sql("Observation", &[("value-quantity", bad)]).is_err());
        }
    }
}
