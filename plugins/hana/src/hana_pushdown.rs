//! Projection and filter pushdown for scans of a whole HANA table (`SELECT * FROM "S"."T"`, as an attached catalog
//! binds its tables): the scan selects only the columns the query reads and lets HANA evaluate the filters it can
//! express exactly, instead of streaming the whole table into the engine.

use duckdb_neo::{
    expression::{Expression, ExpressionType},
    logical_type::LogicalTypeID as LogicalTypeId,
    value::Value,
};

pub(crate) fn quote_identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn quote_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// Length of the double-quoted identifier at the start of `s`, quotes included, or `None` when `s` does not start
/// with one.
fn quoted_identifier_len(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'"') {
        return None;
    }
    let mut i = 1;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            if bytes.get(i + 1) == Some(&b'"') {
                i += 2;
                continue;
            }
            return (i > 1).then_some(i + 1);
        }
        i += 1;
    }
    None
}

/// The `"S"."T"` of a query that reads one whole table, `SELECT * FROM "S"."T"`; `None` for any other query.
pub(crate) fn plain_table_source(query: &str) -> Option<&str> {
    let source = query.trim().strip_prefix("SELECT * FROM ")?;
    let schema_len = quoted_identifier_len(source)?;
    let rest = source[schema_len..].strip_prefix('.')?;
    let table_len = quoted_identifier_len(rest)?;
    (table_len == rest.len()).then_some(source)
}

/// The query that reads `columns` of `source` (`"S"."T"`) where every one of `filters` holds.
pub(crate) fn table_select(source: &str, columns: &[&str], filters: &[String]) -> String {
    let select_list = columns.iter().map(|name| quote_identifier(name)).collect::<Vec<_>>().join(", ");
    let mut query = format!("SELECT {select_list} FROM {source}");
    if !filters.is_empty() {
        query.push_str(" WHERE ");
        query.push_str(&filters.join(" AND "));
    }
    query
}

/// A HANA literal for a constant, or `None` for a NULL or a type whose literal is not rendered exactly.
fn literal(value: &Value) -> Option<String> {
    if value.is_null().ok()? {
        return None;
    }
    match value.logical_type().ok()?.id().ok()? {
        LogicalTypeId::Boolean => Some(if value.get::<bool>().ok()?? { "TRUE" } else { "FALSE" }.to_string()),
        LogicalTypeId::TinyInt
        | LogicalTypeId::SmallInt
        | LogicalTypeId::Integer
        | LogicalTypeId::BigInt
        | LogicalTypeId::UTinyInt
        | LogicalTypeId::USmallInt
        | LogicalTypeId::UInteger => Some(value.get::<i64>().ok()??.to_string()),
        LogicalTypeId::UBigInt => Some(value.get::<u64>().ok()??.to_string()),
        LogicalTypeId::Float | LogicalTypeId::Double => {
            let number = value.get::<f64>().ok()??;
            number.is_finite().then(|| format!("{number:?}"))
        }
        LogicalTypeId::Varchar => Some(quote_literal(&value.get::<String>().ok()??)),
        _ => None,
    }
}

/// The width of a signed integer type, `None` for any other type.
fn integer_width(type_id: LogicalTypeId) -> Option<u8> {
    match type_id {
        LogicalTypeId::TinyInt => Some(1),
        LogicalTypeId::SmallInt => Some(2),
        LogicalTypeId::Integer => Some(4),
        LogicalTypeId::BigInt => Some(8),
        LogicalTypeId::HugeInt => Some(16),
        _ => None,
    }
}

/// The most values a runtime join filter's `IN` list may carry into a HANA statement; a longer list is left to the
/// engine, so that a join against many keys does not turn into a statement HANA struggles to parse.
pub(crate) const MAX_RUNTIME_IN_LIST: usize = 1000;

/// The columns a pushed filter may reference: names by bind-declared index, `false` in `filterable` for a column HANA
/// would not compare the way the engine does. `resolve` maps a column reference of the filter to its bind-declared
/// index, and `max_in_list` bounds the `IN` lists the filter may render.
pub(crate) struct FilterColumns<'a> {
    pub names: &'a [String],
    pub filterable: &'a [bool],
    pub resolve: &'a dyn Fn(usize) -> Option<usize>,
    pub max_in_list: usize,
}

/// `expression` as an equivalent HANA predicate, or `None` when any part of it cannot be expressed exactly.
pub(crate) fn filter_sql(expression: &Expression<'_>, columns: &FilterColumns<'_>) -> Option<String> {
    let children = expression.children().ok()?;
    let child = |index: usize| filter_sql(children.get(index)?, columns);
    let binary = |operator: &str| (children.len() == 2).then(|| Some(format!("({} {operator} {})", child(0)?, child(1)?)))?;
    match expression.expression_type().ok()? {
        ExpressionType::BoundColumnRef => {
            let index = (columns.resolve)(expression.reference_index().ok()?)?;
            columns
                .filterable
                .get(index)
                .copied()
                .filter(|&filterable| filterable)
                .and_then(|_| columns.names.get(index))
                .map(|name| quote_identifier(name))
        }
        ExpressionType::ValueConstant => literal(&expression.get_constant_value().ok()?),
        // A widening integer cast keeps every value, so the operand compares as the cast does: the engine puts one on
        // a column that is joined with a wider integer column.
        ExpressionType::OperatorCast if children.len() == 1 => {
            let from = integer_width(children[0].return_type().ok()?.id().ok()?)?;
            let to = integer_width(expression.return_type().ok()?.id().ok()?)?;
            (to >= from).then(|| child(0))?
        }
        ExpressionType::CompareEqual => binary("="),
        ExpressionType::CompareNotEqual => binary("<>"),
        ExpressionType::CompareLessThan => binary("<"),
        ExpressionType::CompareGreaterThan => binary(">"),
        ExpressionType::CompareLessThanOrEqualTo => binary("<="),
        ExpressionType::CompareGreaterThanOrEqualTo => binary(">="),
        kind @ (ExpressionType::CompareIn | ExpressionType::CompareNotIn) => {
            if children.len() < 2 || children.len() - 1 > columns.max_in_list {
                return None;
            }
            let candidates = (1..children.len()).map(child).collect::<Option<Vec<_>>>()?;
            let operator = if matches!(kind, ExpressionType::CompareIn) { "IN" } else { "NOT IN" };
            Some(format!("({} {operator} ({}))", child(0)?, candidates.join(", ")))
        }
        ExpressionType::OperatorIsNull if children.len() == 1 => Some(format!("({} IS NULL)", child(0)?)),
        ExpressionType::OperatorIsNotNull if children.len() == 1 => Some(format!("({} IS NOT NULL)", child(0)?)),
        ExpressionType::OperatorNot if children.len() == 1 => Some(format!("(NOT {})", child(0)?)),
        kind @ (ExpressionType::ConjunctionAnd | ExpressionType::ConjunctionOr) => {
            if children.is_empty() {
                return None;
            }
            let operands = (0..children.len()).map(child).collect::<Option<Vec<_>>>()?;
            let operator = if matches!(kind, ExpressionType::ConjunctionAnd) { " AND " } else { " OR " };
            Some(format!("({})", operands.join(operator)))
        }
        _ => None,
    }
}

/// A HANA predicate that every row matching `expression` satisfies, possibly matching more; the engine must still
/// apply `expression` itself. `BETWEEN` widens to inclusive bounds, since the expression API does not report
/// whether each bound is inclusive, and conjuncts that cannot be expressed are dropped.
pub(crate) fn superset_filter_sql(expression: &Expression<'_>, columns: &FilterColumns<'_>) -> Option<String> {
    if let Some(exact) = filter_sql(expression, columns) {
        return Some(exact);
    }
    let children = expression.children().ok()?;
    match expression.expression_type().ok()? {
        ExpressionType::CompareBetween if children.len() == 3 => {
            let operand = |index: usize| filter_sql(&children[index], columns);
            let (value, lower, upper) = (operand(0)?, operand(1)?, operand(2)?);
            Some(format!("({value} >= {lower} AND {value} <= {upper})"))
        }
        ExpressionType::ConjunctionAnd => {
            let operands: Vec<String> =
                children.iter().filter_map(|child| superset_filter_sql(child, columns)).collect();
            (!operands.is_empty()).then(|| format!("({})", operands.join(" AND ")))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_whole_table_scans() {
        assert_eq!(plain_table_source(r#"SELECT * FROM "CDM"."PERSON""#), Some(r#""CDM"."PERSON""#));
        assert_eq!(plain_table_source(r#"SELECT * FROM "a""b"."t""#), Some(r#""a""b"."t""#));
    }

    #[test]
    fn leaves_other_queries_alone() {
        for query in [
            r#"SELECT * FROM "CDM"."PERSON" WHERE 1 = 1"#,
            r#"SELECT * FROM "CDM"."PERSON" ORDER BY 1"#,
            r#"SELECT * FROM "CDM""#,
            r#"SELECT * FROM CDM.PERSON"#,
            r#"SELECT a FROM "CDM"."PERSON""#,
            r#"SELECT * FROM ""."PERSON""#,
            r#"SELECT * FROM "CDM"."PERSON"; DROP TABLE x"#,
        ] {
            assert_eq!(plain_table_source(query), None, "{query}");
        }
    }

    #[test]
    fn builds_the_table_select() {
        assert_eq!(
            table_select(r#""CDM"."CONCEPT""#, &["CONCEPT_ID", "a\"b"], &[]),
            r#"SELECT "CONCEPT_ID", "a""b" FROM "CDM"."CONCEPT""#
        );
        assert_eq!(
            table_select(
                r#""R"."ACHILLES_RESULTS""#,
                &["COUNT_VALUE"],
                &["(\"ANALYSIS_ID\" = 2)".to_string(), "(\"STRATUM_1\" IS NOT NULL)".to_string()]
            ),
            r#"SELECT "COUNT_VALUE" FROM "R"."ACHILLES_RESULTS" WHERE ("ANALYSIS_ID" = 2) AND ("STRATUM_1" IS NOT NULL)"#
        );
    }

    #[test]
    fn quotes_string_literals() {
        assert_eq!(quote_literal("O'Brien"), "'O''Brien'");
    }
}
