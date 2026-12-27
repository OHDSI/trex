//! SQL decomposition for distributed queries.
//!
//! Splits a query into one part that every shard runs and a merge query over
//! the collected shard results (`_merged`), so that the outcome equals running
//! the query on a single node. Queries that cannot be split are an error.

use std::collections::HashMap;
use std::ops::ControlFlow;

use sqlparser::ast::{
    visit_expressions_mut, BinaryOperator, Distinct, DuplicateTreatment, Expr, Function,
    FunctionArg, FunctionArgExpr, FunctionArguments, GroupByExpr, Ident, Offset, OrderByExpr,
    Query, Select, SelectItem, SetExpr, SetOperator, SetQuantifier, Statement, Value, Visit,
    VisitMut, Visitor, VisitorMut,
};
use sqlparser::dialect::{DuckDbDialect, GenericDialect};
use sqlparser::parser::{Parser, ParserError};

#[derive(Debug, Clone, PartialEq)]
pub struct DecomposedQuery {
    pub node_sql: String,
    pub merge_sql: String,
    pub has_aggregations: bool,
}

/// Merge query of plain concatenation.
pub const MERGE_ALL: &str = "SELECT * FROM _merged";

/// Prefix of the helper columns that shards return next to the user's columns.
pub const HELPER_PREFIX: &str = "_trex_";

/// Aggregates computed per shard, with the function that merges the partials.
const MERGEABLE: &[(&str, &str)] = &[
    ("COUNT", "SUM"),
    ("COUNT_IF", "SUM"),
    ("COUNTIF", "SUM"),
    ("SUM", "SUM"),
    ("MIN", "MIN"),
    ("MAX", "MAX"),
    ("BOOL_AND", "BOOL_AND"),
    ("BOOL_OR", "BOOL_OR"),
    ("BIT_AND", "BIT_AND"),
    ("BIT_OR", "BIT_OR"),
    ("BIT_XOR", "BIT_XOR"),
    ("PRODUCT", "PRODUCT"),
    ("ANY_VALUE", "ANY_VALUE"),
    ("ARBITRARY", "ANY_VALUE"),
    ("FIRST", "ANY_VALUE"),
    ("LAST", "ANY_VALUE"),
];

/// Aggregates that need all rows of a group in one place.
const NOT_MERGEABLE: &[&str] = &[
    "APPROX_COUNT_DISTINCT",
    "APPROX_QUANTILE",
    "APPROX_TOP_K",
    "ARGMAX",
    "ARGMIN",
    "ARG_MAX",
    "ARG_MAX_NULL",
    "ARG_MIN",
    "ARG_MIN_NULL",
    "ARRAY_AGG",
    "BITSTRING_AGG",
    "CORR",
    "COVAR_POP",
    "COVAR_SAMP",
    "ENTROPY",
    "FAVG",
    "FSUM",
    "GEOMEAN",
    "GEOMETRIC_MEAN",
    "GROUP_CONCAT",
    "HISTOGRAM",
    "HISTOGRAM_EXACT",
    "JSON_GROUP_ARRAY",
    "JSON_GROUP_OBJECT",
    "JSON_GROUP_STRUCTURE",
    "KAHAN_SUM",
    "KURTOSIS",
    "KURTOSIS_POP",
    "LIST",
    "LISTAGG",
    "MAD",
    "MAX_BY",
    "MEDIAN",
    "MIN_BY",
    "MODE",
    "PERCENTILE_CONT",
    "PERCENTILE_DISC",
    "QUANTILE",
    "QUANTILE_CONT",
    "QUANTILE_DISC",
    "REGR_AVGX",
    "REGR_AVGY",
    "REGR_COUNT",
    "REGR_INTERCEPT",
    "REGR_R2",
    "REGR_SLOPE",
    "REGR_SXX",
    "REGR_SXY",
    "REGR_SYY",
    "RESERVOIR_QUANTILE",
    "SEM",
    "SKEWNESS",
    "STDDEV",
    "STDDEV_POP",
    "STDDEV_SAMP",
    "STRING_AGG",
    "SUMKAHAN",
    "SUM_NO_OVERFLOW",
    "VARIANCE",
    "VAR_POP",
    "VAR_SAMP",
    "WAVG",
    "WEIGHTED_AVG",
];

pub fn unsupported(what: impl std::fmt::Display) -> String {
    format!(
        "{what} cannot be combined across shards; \
         trex_db_set_distributed(true) runs such queries on the distributed engine"
    )
}

/// The generic dialect accepts most of the engine's syntax, the DuckDB one the
/// rest, such as FILTER on aggregates.
pub fn parse_statements(sql: &str) -> Result<Vec<Statement>, ParserError> {
    Parser::parse_sql(&GenericDialect {}, sql)
        .or_else(|e| Parser::parse_sql(&DuckDbDialect {}, sql).map_err(|_| e))
}

/// Decompose a query over shards whose rows are distributed arbitrarily.
pub fn decompose_query(sql: &str) -> Result<DecomposedQuery, String> {
    let statements = parse_statements(sql).map_err(|e| format!("parse error: {e}"))?;
    match statements.as_slice() {
        [Statement::Query(query)] => decompose(query, false),
        [_] => Ok(DecomposedQuery {
            node_sql: sql.to_string(),
            merge_sql: MERGE_ALL.to_string(),
            has_aggregations: false,
        }),
        _ => Err("Expected exactly one SQL statement".to_string()),
    }
}

/// Decompose `query`. With `groups_are_local`, all rows of each group (of
/// GROUP BY, DISTINCT and window partitions) are known to be on one shard.
pub fn decompose(query: &Query, groups_are_local: bool) -> Result<DecomposedQuery, String> {
    let mut query = query.clone();

    if !query.limit_by.is_empty() || query.for_clause.is_some() || query.settings.is_some() {
        return Err(unsupported("This query form"));
    }
    if let Some(fetch) = query.fetch.take() {
        if fetch.with_ties || fetch.percent || query.limit.is_some() {
            return Err(unsupported("FETCH with ties or percent"));
        }
        query.limit = Some(fetch.quantity.unwrap_or_else(|| number(1)));
    }

    let body = std::mem::replace(query.body.as_mut(), SetExpr::Values(empty_values()));
    match body {
        SetExpr::Select(select) => {
            let mut select = *select;
            if select.top.is_some() {
                return Err(unsupported("SELECT TOP"));
            }
            resolve_group_by(&mut select)?;
            if is_grouped(&select, &query) && !groups_are_local {
                decompose_grouped(&query, &select)
            } else {
                if has_window(&select, &query) && !groups_are_local {
                    return Err(unsupported("A window function over several shards"));
                }
                decompose_rows(query, select)
            }
        }
        SetExpr::Query(inner)
            if query.with.is_none()
                && query.order_by.is_none()
                && query.limit.is_none()
                && query.offset.is_none() =>
        {
            decompose(&inner, groups_are_local)
        }
        body => {
            let distinct = matches!(&body, SetExpr::SetOperation { set_quantifier, .. }
                if !matches!(set_quantifier, SetQuantifier::All | SetQuantifier::AllByName));
            if !is_row_wise_body(&body, distinct) {
                return Err(unsupported("This set operation"));
            }
            *query.body = body;
            decompose_set_operation(query, distinct)
        }
    }
}

/// The query for a table with a single shard: that shard runs it unchanged,
/// except that aggregates get the same output names as with several shards.
pub fn single_shard(query: &Query) -> DecomposedQuery {
    let mut query = query.clone();
    if let SetExpr::Select(select) = query.body.as_mut() {
        for item in &mut select.projection {
            if let SelectItem::UnnamedExpr(expr) = item {
                if is_aggregate(expr) {
                    *item = SelectItem::ExprWithAlias {
                        alias: Ident::new(default_label(expr)),
                        expr: expr.clone(),
                    };
                }
            }
        }
    }
    DecomposedQuery {
        node_sql: query.to_string(),
        merge_sql: MERGE_ALL.to_string(),
        has_aggregations: false,
    }
}

/// True if running `query` on each shard and concatenating the results equals
/// running it over all rows.
pub fn is_row_wise(query: &Query) -> bool {
    query.limit.is_none()
        && query.offset.is_none()
        && query.fetch.is_none()
        && query.limit_by.is_empty()
        && is_row_wise_body(&query.body, false)
}

fn is_row_wise_body(body: &SetExpr, allow_distinct_union: bool) -> bool {
    match body {
        SetExpr::Select(select) => is_row_wise_select(select),
        SetExpr::Query(query) => is_row_wise(query),
        SetExpr::SetOperation { op: SetOperator::Union, set_quantifier, left, right } => {
            (allow_distinct_union
                || matches!(set_quantifier, SetQuantifier::All | SetQuantifier::AllByName))
                && is_row_wise_body(left, allow_distinct_union)
                && is_row_wise_body(right, allow_distinct_union)
        }
        _ => false,
    }
}

fn is_row_wise_select(select: &Select) -> bool {
    !select.from.is_empty()
        && select.top.is_none()
        && select.distinct.is_none()
        && select.having.is_none()
        && select.qualify.is_none()
        && matches!(&select.group_by, GroupByExpr::Expressions(e, m) if e.is_empty() && m.is_empty())
        && !any_expr(&select.projection, &|e| is_aggregate(e) || is_window(e))
}

/// GROUP BY, or an aggregate over the whole input.
pub fn is_grouped(select: &Select, query: &Query) -> bool {
    !matches!(&select.group_by, GroupByExpr::Expressions(e, m) if e.is_empty() && m.is_empty())
        || select.having.is_some()
        || any_expr(&select.projection, &is_aggregate)
        || any_expr(&select.qualify, &is_aggregate)
        || any_expr(&query.order_by, &is_aggregate)
}

pub fn has_window(select: &Select, query: &Query) -> bool {
    any_expr(&select.projection, &is_window)
        || any_expr(&select.qualify, &is_window)
        || any_expr(&query.order_by, &is_window)
}

fn function_name(f: &Function) -> String {
    f.name.0.last().map(|i| i.value.to_uppercase()).unwrap_or_default()
}

fn is_aggregate(expr: &Expr) -> bool {
    matches!(expr, Expr::Function(f) if f.over.is_none() && {
        let name = function_name(f);
        name == "AVG"
            || MERGEABLE.iter().any(|(n, _)| *n == name)
            || NOT_MERGEABLE.contains(&name.as_str())
    })
}

pub fn is_window(expr: &Expr) -> bool {
    matches!(expr, Expr::Function(f) if f.over.is_some())
}

/// Visits expressions outside nested queries.
struct OuterExprs<'a>(usize, &'a dyn Fn(&Expr) -> bool);

impl Visitor for OuterExprs<'_> {
    type Break = ();

    fn pre_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
        self.0 += 1;
        ControlFlow::Continue(())
    }

    fn post_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
        self.0 -= 1;
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<()> {
        if self.0 == 0 && (self.1)(expr) {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    }
}

pub fn any_expr<V: Visit>(node: &V, pred: &dyn Fn(&Expr) -> bool) -> bool {
    node.visit(&mut OuterExprs(0, pred)).is_break()
}

fn number(n: usize) -> Expr {
    Expr::Value(Value::Number(n.to_string(), false))
}

fn empty_values() -> sqlparser::ast::Values {
    sqlparser::ast::Values { explicit_row: false, rows: vec![] }
}

fn helper(kind: &str, index: usize) -> String {
    format!("{HELPER_PREFIX}{kind}{index}")
}

fn is_helper(expr: &Expr) -> bool {
    matches!(expr, Expr::Identifier(id) if id.value.starts_with(HELPER_PREFIX))
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn parse_expr(sql: &str) -> Result<Expr, String> {
    Parser::new(&GenericDialect {})
        .try_with_sql(sql)
        .and_then(|mut p| p.parse_expr())
        .map_err(|e| format!("parse error: {e}"))
}

/// Text form for comparing expressions; identifiers are case-insensitive.
pub fn expr_key(expr: &Expr) -> String {
    let mut expr = expr.clone();
    let fold = |ids: &mut Vec<Ident>| {
        for id in ids {
            *id = Ident::new(id.value.to_lowercase());
        }
    };
    let _ = visit_expressions_mut(&mut expr, |e| {
        match e {
            Expr::Identifier(id) => *id = Ident::new(id.value.to_lowercase()),
            Expr::CompoundIdentifier(ids) => fold(ids),
            Expr::Function(f) => fold(&mut f.name.0),
            _ => {}
        }
        ControlFlow::<()>::Continue(())
    });
    expr.to_string()
}

/// The column name of an unqualified or qualified column reference.
pub fn column_name(expr: &Expr) -> Option<&Ident> {
    match expr {
        Expr::Identifier(id) => Some(id),
        Expr::CompoundIdentifier(ids) => ids.last(),
        _ => None,
    }
}

fn ordinal(expr: &Expr) -> Option<usize> {
    match expr {
        Expr::Value(Value::Number(n, _)) => n.parse().ok(),
        _ => None,
    }
}

fn item_expr(item: &SelectItem) -> Option<(&Expr, Option<&Ident>)> {
    match item {
        SelectItem::UnnamedExpr(e) => Some((e, None)),
        SelectItem::ExprWithAlias { expr, alias } => Some((expr, Some(alias))),
        _ => None,
    }
}

/// The projected expression with the given output alias.
fn aliased<'a>(select: &'a Select, name: &Ident) -> Option<&'a Expr> {
    select.projection.iter().filter_map(item_expr).find_map(|(expr, alias)| {
        alias.filter(|a| a.value.eq_ignore_ascii_case(&name.value)).map(|_| expr)
    })
}

/// Replace GROUP BY ALL and ordinals by the expressions they stand for.
pub fn resolve_group_by(select: &mut Select) -> Result<(), String> {
    let items: Option<Vec<&Expr>> =
        select.projection.iter().map(|i| item_expr(i).map(|(e, _)| e)).collect();
    let resolved = match &select.group_by {
        GroupByExpr::All(modifiers) if modifiers.is_empty() => items
            .ok_or_else(|| unsupported("GROUP BY ALL with *"))?
            .into_iter()
            .filter(|e| !any_expr(*e, &is_aggregate))
            .cloned()
            .collect(),
        GroupByExpr::Expressions(exprs, modifiers) if modifiers.is_empty() => {
            let mut resolved = Vec::with_capacity(exprs.len());
            for expr in exprs {
                let special = match expr {
                    Expr::GroupingSets(_) | Expr::Cube(_) | Expr::Rollup(_) => true,
                    Expr::Function(f) => {
                        matches!(function_name(f).as_str(), "ROLLUP" | "CUBE" | "GROUPING SETS")
                    }
                    _ => false,
                };
                if special {
                    return Err(unsupported("GROUPING SETS, ROLLUP or CUBE"));
                }
                resolved.push(match (ordinal(expr), &items) {
                    (Some(n), Some(items)) => (*items
                        .get(n.wrapping_sub(1))
                        .ok_or_else(|| format!("GROUP BY position {n} is not in the select list"))?)
                    .clone(),
                    (Some(_), None) => return Err(unsupported("GROUP BY position with *")),
                    _ => expr.clone(),
                });
            }
            resolved
        }
        _ => return Err(unsupported("GROUPING SETS, ROLLUP or CUBE")),
    };
    select.group_by = GroupByExpr::Expressions(resolved, vec![]);
    Ok(())
}

fn order_suffix(order: &OrderByExpr) -> String {
    let mut s = String::new();
    match order.asc {
        Some(true) => s.push_str(" ASC"),
        Some(false) => s.push_str(" DESC"),
        None => {}
    }
    match order.nulls_first {
        Some(true) => s.push_str(" NULLS FIRST"),
        Some(false) => s.push_str(" NULLS LAST"),
        None => {}
    }
    s
}

/// `prefix item, item` or nothing for an empty list.
fn clause(prefix: &str, items: &[String]) -> String {
    if items.is_empty() {
        String::new()
    } else {
        format!(" {prefix} {}", items.join(", "))
    }
}

fn limit_clause(query: &Query) -> String {
    let limit = query.limit.as_ref().map(|l| format!(" LIMIT {l}")).unwrap_or_default();
    let offset = query.offset.as_ref().map(|o| format!(" OFFSET {}", o.value)).unwrap_or_default();
    limit + &offset
}

/// Shards only need to return the first LIMIT + OFFSET rows.
fn push_down_limit(query: &mut Query) {
    query.limit = match (query.limit.take(), query.offset.take()) {
        (Some(limit), Some(Offset { value, .. })) => Some(Expr::BinaryOp {
            left: Box::new(limit),
            op: BinaryOperator::Plus,
            right: Box::new(value),
        }),
        (limit, _) => limit,
    };
    if query.limit.is_none() {
        query.order_by = None;
    }
}

/// Shards run the whole select; the merge applies DISTINCT, ORDER BY, LIMIT
/// and OFFSET. Sort keys travel as helper columns, because they need not be
/// part of the result.
fn decompose_rows(mut query: Query, mut select: Select) -> Result<DecomposedQuery, String> {
    let distinct = select.distinct.clone();
    let has_wildcard = select.projection.iter().any(|i| item_expr(i).is_none());
    let mut helpers: Vec<(String, Expr)> = Vec::new();
    let mut order: Vec<String> = Vec::new();

    for item in query.order_by.iter().flat_map(|o| &o.exprs) {
        let suffix = order_suffix(item);
        let is_all = matches!(&item.expr, Expr::Identifier(id)
            if id.quote_style.is_none() && id.value.eq_ignore_ascii_case("all"));
        if ordinal(&item.expr).is_some() || is_all {
            order.push(format!("{}{suffix}", item.expr));
            continue;
        }
        // Text loses its collation on the way, so reapply it in the merge.
        let (expr, collation) = match &item.expr {
            Expr::Collate { expr, collation } => (expr.as_ref(), format!(" COLLATE {collation}")),
            expr => (expr, String::new()),
        };
        let expr = match expr {
            Expr::Identifier(id) => aliased(&select, id).unwrap_or(expr),
            _ => expr,
        };
        if matches!(distinct, Some(Distinct::Distinct)) {
            let selected = select.projection.iter().filter_map(item_expr).any(|(e, _)| {
                expr_key(e) == expr_key(expr)
                    || matches!((column_name(e), column_name(expr)), (Some(a), Some(b))
                        if a.value.eq_ignore_ascii_case(&b.value))
            });
            if !selected && !(has_wildcard && column_name(expr).is_some()) {
                return Err(format!(
                    "With SELECT DISTINCT, ORDER BY expression {expr} must appear in the select list"
                ));
            }
        }
        let name = helper("s", helpers.len());
        order.push(format!("{name}{collation}{suffix}"));
        helpers.push((name, expr.clone()));
    }

    let mut on: Vec<String> = Vec::new();
    if let Some(Distinct::On(exprs)) = &distinct {
        for expr in exprs {
            let expr = match (ordinal(expr), expr) {
                (Some(n), _) if !has_wildcard => {
                    select.projection.get(n.wrapping_sub(1)).and_then(item_expr).map(|(e, _)| e)
                }
                (Some(_), _) => None,
                (None, Expr::Identifier(id)) => Some(aliased(&select, id).unwrap_or(expr)),
                _ => Some(expr),
            }
            .ok_or_else(|| unsupported("DISTINCT ON position"))?;
            let name = helper("k", helpers.len());
            on.push(name.clone());
            helpers.push((name, expr.clone()));
        }
    }

    let order_by = clause("ORDER BY", &order);
    let visible = if helpers.is_empty() {
        "*".to_string()
    } else {
        let names: Vec<&str> = helpers.iter().map(|(n, _)| n.as_str()).collect();
        format!("* EXCLUDE ({})", names.join(", "))
    };
    let source = match &distinct {
        None => "FROM _merged".to_string(),
        Some(Distinct::Distinct) => "FROM (SELECT DISTINCT * FROM _merged) AS _rows".to_string(),
        Some(Distinct::On(_)) => format!(
            "FROM (SELECT DISTINCT ON ({}) * FROM _merged{order_by}) AS _rows",
            on.join(", ")
        ),
    };
    let merge_sql = format!("SELECT {visible} {source}{order_by}{}", limit_clause(&query));

    select.projection.extend(helpers.into_iter().map(|(name, expr)| SelectItem::ExprWithAlias {
        expr,
        alias: Ident::new(name),
    }));
    if matches!(distinct, Some(Distinct::On(_))) {
        // The first row of each key depends on the order, so keep it.
        query.limit = None;
        query.offset = None;
    } else {
        push_down_limit(&mut query);
    }
    *query.body = SetExpr::Select(Box::new(select));

    Ok(DecomposedQuery {
        node_sql: query.to_string(),
        merge_sql,
        has_aggregations: false,
    })
}

/// ORDER BY of a set operation can only name output columns.
fn decompose_set_operation(mut query: Query, distinct: bool) -> Result<DecomposedQuery, String> {
    let order: Vec<String> =
        query.order_by.iter().flat_map(|o| &o.exprs).map(|o| o.to_string()).collect();
    let merge_sql = format!(
        "SELECT {}* FROM _merged{}{}",
        if distinct { "DISTINCT " } else { "" },
        clause("ORDER BY", &order),
        limit_clause(&query),
    );
    push_down_limit(&mut query);
    Ok(DecomposedQuery {
        node_sql: query.to_string(),
        merge_sql,
        has_aggregations: false,
    })
}

/// Columns a shard returns for a grouped query.
#[derive(Default)]
struct GroupedPlan {
    groups: Vec<(String, Expr)>,
    /// Arguments of DISTINCT aggregates. Shards group by them as well, so the
    /// merge sees each distinct value at least once.
    distinct_args: Vec<String>,
    partials: Vec<String>,
    /// Select items that a GROUP BY name may refer to, with their merge form.
    named_items: Vec<(String, Expr)>,
}

fn position(list: &mut Vec<String>, sql: String) -> usize {
    match list.iter().position(|s| *s == sql) {
        Some(i) => i,
        None => {
            list.push(sql);
            list.len() - 1
        }
    }
}

impl GroupedPlan {
    fn partial(&mut self, sql: String) -> String {
        helper("a", position(&mut self.partials, sql))
    }

    /// The merge expression of an aggregate, registering its shard columns.
    fn merge_aggregate(&mut self, f: &Function) -> Result<Expr, String> {
        let name = function_name(f);
        let merge = MERGEABLE.iter().find(|(n, _)| *n == name).map(|(_, m)| *m);
        if merge.is_none() && name != "AVG" {
            return Err(unsupported(format!("Aggregate {}", name.to_lowercase())));
        }
        let list = match &f.args {
            FunctionArguments::List(list)
                if list.clauses.is_empty()
                    && list.args.len() <= 1
                    && f.within_group.is_empty()
                    && f.null_treatment.is_none() =>
            {
                list
            }
            _ => return Err(unsupported(format!("Aggregate {f}"))),
        };
        let filter = f.filter.as_ref().map(|e| format!(" FILTER (WHERE {e})")).unwrap_or_default();
        let count = |partial: String| format!("CAST(COALESCE(SUM({partial}), 0) AS BIGINT)");

        let arg = match list.args.first() {
            None | Some(FunctionArg::Unnamed(FunctionArgExpr::Wildcard))
                if name == "COUNT" && list.duplicate_treatment.is_none() =>
            {
                let partial = self.partial(format!("COUNT(*){filter}"));
                return parse_expr(&count(partial));
            }
            Some(FunctionArg::Unnamed(FunctionArgExpr::Expr(e))) => e,
            _ => return Err(unsupported(format!("Aggregate {f}"))),
        };

        let distinct = matches!(list.duplicate_treatment, Some(DuplicateTreatment::Distinct));
        if distinct && !matches!(merge, Some(m) if m == name && m != "SUM" && m != "PRODUCT" && m != "BIT_XOR")
        {
            let value = match &f.filter {
                Some(filter) => format!("CASE WHEN {filter} THEN {arg} END"),
                None => arg.to_string(),
            };
            let column = helper("d", position(&mut self.distinct_args, value));
            return parse_expr(&format!("{name}(DISTINCT {column})"));
        }

        let sql = match merge {
            None => {
                let sum = self.partial(format!("SUM({arg}){filter}"));
                let n = self.partial(format!("COUNT({arg}){filter}"));
                format!("SUM({sum}) / NULLIF(SUM({n}), 0)")
            }
            Some(merge) => {
                let partial = self.partial(format!("{name}({arg}){filter}"));
                if name.starts_with("COUNT") {
                    count(partial)
                } else {
                    format!("{merge}({partial})")
                }
            }
        };
        // Parenthesised so that it can replace a function call anywhere.
        parse_expr(&if merge.is_none() { format!("({sql})") } else { sql })
    }
}

/// Rewrites an expression of the grouped query to one over `_merged`.
struct MergeRewriter<'a> {
    plan: &'a mut GroupedPlan,
    aliases: &'a HashMap<String, Expr>,
}

impl MergeRewriter<'_> {
    fn rewrite(&mut self, expr: &Expr) -> Result<Expr, String> {
        let mut expr = expr.clone();
        match VisitMut::visit(&mut expr, self) {
            ControlFlow::Break(e) => Err(e),
            ControlFlow::Continue(()) => Ok(expr),
        }
    }

    /// ORDER BY and DISTINCT ON prefer output columns over input columns.
    fn rewrite_output(&mut self, expr: &Expr) -> Result<Expr, String> {
        match expr {
            Expr::Identifier(id) if self.aliases.contains_key(&id.value.to_lowercase()) => {
                Ok(self.aliases[&id.value.to_lowercase()].clone())
            }
            _ => self.rewrite(expr),
        }
    }

    fn column(&self, expr: &Expr) -> Result<Expr, String> {
        if let Expr::Identifier(id) = expr {
            if let Some(e) = self.aliases.get(&id.value.to_lowercase()) {
                return Ok(e.clone());
            }
        }
        let name = column_name(expr).map(|i| i.value.to_lowercase());
        let mut matches = self.plan.groups.iter().enumerate().filter(|(_, (_, e))| {
            column_name(e).map(|i| i.value.to_lowercase()) == name
        });
        match (matches.next(), matches.next()) {
            (Some((i, _)), None) => Ok(Expr::Identifier(Ident::new(helper("g", i)))),
            _ => Err(format!(
                "Column {expr} must appear in the GROUP BY clause or be used in an aggregate function"
            )),
        }
    }
}

impl VisitorMut for MergeRewriter<'_> {
    type Break = String;

    fn pre_visit_query(&mut self, _: &mut Query) -> ControlFlow<String> {
        ControlFlow::Break(unsupported("A subquery in the select list, HAVING or ORDER BY of a grouped query"))
    }

    fn pre_visit_expr(&mut self, expr: &mut Expr) -> ControlFlow<String> {
        // Children of already rewritten expressions are visited too.
        if is_helper(expr) || (is_aggregate(expr) && any_expr(expr, &is_helper)) {
            return ControlFlow::Continue(());
        }
        let key = expr_key(expr);
        let rewritten = if let Some(i) = self.plan.groups.iter().position(|(k, _)| *k == key) {
            Ok(Expr::Identifier(Ident::new(helper("g", i))))
        } else if let Some((_, item)) = self.plan.named_items.iter().find(|(k, _)| *k == key) {
            Ok(item.clone())
        } else {
            match &*expr {
                Expr::Function(f) if is_aggregate(expr) => self.plan.merge_aggregate(f),
                Expr::Identifier(_) | Expr::CompoundIdentifier(_) => self.column(expr),
                _ => return ControlFlow::Continue(()),
            }
        };
        match rewritten {
            Ok(e) => {
                *expr = e;
                ControlFlow::Continue(())
            }
            Err(e) => ControlFlow::Break(e),
        }
    }
}

fn sanitize_label(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric() || *c == '_')
        .collect::<String>()
        .to_lowercase()
}

/// Output name of a select item without an alias.
fn default_label(expr: &Expr) -> String {
    if let Some(id) = column_name(expr) {
        return id.to_string();
    }
    if let (Expr::Function(f), true) = (expr, is_aggregate(expr)) {
        let arg = match &f.args {
            FunctionArguments::List(list) => match list.args.first() {
                Some(FunctionArg::Unnamed(FunctionArgExpr::Expr(e))) => match e {
                    Expr::CompoundIdentifier(ids) => ids
                        .iter()
                        .map(|id| sanitize_label(&id.value))
                        .collect::<Vec<_>>()
                        .join("_"),
                    e => sanitize_label(&e.to_string()),
                },
                _ => "star".to_string(),
            },
            _ => "star".to_string(),
        };
        return quoted(&format!("{}_{arg}", function_name(f).to_lowercase()));
    }
    quoted(&expr.to_string())
}

/// Shards compute partial aggregates per group, the merge combines them and
/// evaluates everything that depends on complete groups.
fn decompose_grouped(query: &Query, select: &Select) -> Result<DecomposedQuery, String> {
    if !select.named_window.is_empty() {
        return Err(unsupported("A WINDOW clause in a grouped query"));
    }
    let GroupByExpr::Expressions(groups, _) = &select.group_by else {
        return Err(unsupported("GROUP BY ALL"));
    };
    let mut plan = GroupedPlan::default();
    for group in groups {
        let key = expr_key(group);
        if !plan.groups.iter().any(|(k, _)| *k == key) {
            plan.groups.push((key, group.clone()));
        }
    }

    let mut node_items: Vec<String> = Vec::new();
    let mut aliases: HashMap<String, Expr> = HashMap::new();
    let mut projection: Vec<String> = Vec::new();

    for (i, item) in select.projection.iter().enumerate() {
        let (expr, alias) =
            item_expr(item).ok_or_else(|| unsupported("SELECT * in a grouped query"))?;
        let names_group = |a: &&Ident| {
            groups.iter().any(|g| matches!(g, Expr::Identifier(id)
                if id.value.eq_ignore_ascii_case(&a.value) && expr_key(expr) != expr_key(g)))
        };
        let merged = if let Some(a) =
            alias.filter(names_group).filter(|_| !any_expr(expr, &is_aggregate))
        {
            // GROUP BY <name> means a column or this item, which only the
            // shard can tell. Either way the item is constant within a group.
            let name = helper("p", i);
            node_items.push(format!("{expr} AS {a}"));
            node_items.push(format!("{expr} AS {name}"));
            let merged = parse_expr(&format!("ANY_VALUE({name})"))?;
            plan.named_items.push((expr_key(expr), merged.clone()));
            merged
        } else {
            MergeRewriter { plan: &mut plan, aliases: &aliases }.rewrite(expr)?
        };
        let label = alias.map(|a| a.to_string()).unwrap_or_else(|| default_label(expr));
        projection.push(format!("{merged} AS {label}"));
        if let Some(a) = alias {
            aliases.entry(a.value.to_lowercase()).or_insert(merged);
        }
    }

    let mut rewriter = MergeRewriter { plan: &mut plan, aliases: &aliases };
    let having = select.having.as_ref().map(|e| rewriter.rewrite(e)).transpose()?;
    let qualify = select.qualify.as_ref().map(|e| rewriter.rewrite(e)).transpose()?;
    let mut order = Vec::new();
    for item in query.order_by.iter().flat_map(|o| &o.exprs) {
        let expr = match &item.expr {
            e if ordinal(e).is_some() => e.clone(),
            e => rewriter.rewrite_output(e)?,
        };
        order.push(format!("{expr}{}", order_suffix(item)));
    }
    let distinct = match &select.distinct {
        None => String::new(),
        Some(Distinct::Distinct) => "DISTINCT ".to_string(),
        Some(Distinct::On(exprs)) => {
            let on: Vec<String> = exprs
                .iter()
                .map(|e| match ordinal(e) {
                    Some(_) => Ok(e.to_string()),
                    None => rewriter.rewrite_output(e).map(|e| e.to_string()),
                })
                .collect::<Result<_, _>>()?;
            format!("DISTINCT ON ({}) ", on.join(", "))
        }
    };

    for (i, (_, expr)) in plan.groups.iter().enumerate() {
        node_items.push(format!("{expr} AS {}", helper("g", i)));
    }
    for (i, sql) in plan.distinct_args.iter().enumerate() {
        node_items.push(format!("{sql} AS {}", helper("d", i)));
    }
    let keys: Vec<String> = (1..=node_items.len()).map(|i| i.to_string()).collect();
    if plan.partials.is_empty() && keys.is_empty() {
        plan.partials.push("COUNT(*)".to_string());
    }
    for (i, sql) in plan.partials.iter().enumerate() {
        node_items.push(format!("{sql} AS {}", helper("a", i)));
    }

    let from: Vec<String> = select.from.iter().map(|t| t.to_string()).collect();
    let node_sql = format!(
        "{}SELECT {}{}{}{}",
        query.with.as_ref().map(|w| format!("{w} ")).unwrap_or_default(),
        node_items.join(", "),
        clause("FROM", &from),
        select.selection.as_ref().map(|e| format!(" WHERE {e}")).unwrap_or_default(),
        clause("GROUP BY", &keys),
    );

    let merge_keys: Vec<String> = (0..plan.groups.len()).map(|i| helper("g", i)).collect();
    let merge_sql = format!(
        "SELECT {distinct}{} FROM _merged{}{}{}{}{}",
        projection.join(", "),
        clause("GROUP BY", &merge_keys),
        having.map(|e| format!(" HAVING {e}")).unwrap_or_default(),
        qualify.map(|e| format!(" QUALIFY {e}")).unwrap_or_default(),
        clause("ORDER BY", &order),
        limit_clause(query),
    );

    Ok(DecomposedQuery {
        node_sql,
        merge_sql,
        has_aggregations: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_simple_select_no_aggregates() {
        let sql = "SELECT id, name FROM users";
        let result = decompose_query(sql).unwrap();
        assert!(!result.has_aggregations);
        assert_eq!(result.node_sql, "SELECT id, name FROM users");
        assert_eq!(result.merge_sql, "SELECT * FROM _merged");
    }

    #[test]
    fn test_select_with_order_by_and_limit() {
        let sql = "SELECT id, name FROM users ORDER BY name LIMIT 10";
        let result = decompose_query(sql).unwrap();
        assert!(!result.has_aggregations);
        // LIMIT and ORDER BY are pushed down to nodes
        assert!(result.node_sql.to_uppercase().contains("ORDER BY"));
        assert!(result.node_sql.to_uppercase().contains("LIMIT"));
        // Merge re-applies them for correctness
        assert!(result.merge_sql.to_uppercase().contains("ORDER BY"));
        assert!(result.merge_sql.to_uppercase().contains("LIMIT"));
    }

    #[test]
    fn test_count_star() {
        let sql = "SELECT COUNT(*) FROM orders";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        assert!(result.node_sql.to_uppercase().contains("COUNT(*)"));
        assert!(result.node_sql.to_uppercase().contains(" AS "));
        assert!(result.merge_sql.to_uppercase().contains("SUM("));
    }

    #[test]
    fn test_count_column() {
        let sql = "SELECT COUNT(id) FROM orders";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        assert!(result.node_sql.to_uppercase().contains("COUNT(ID)"));
        assert!(result.merge_sql.to_uppercase().contains("SUM("));
    }

    #[test]
    fn test_sum() {
        let sql = "SELECT SUM(price) FROM orders";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        assert!(result.node_sql.to_uppercase().contains("SUM(PRICE)"));
        assert!(result.merge_sql.to_uppercase().contains("SUM("));
    }

    #[test]
    fn test_min_max() {
        let sql = "SELECT MIN(price), MAX(price) FROM orders";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        assert!(result.node_sql.to_uppercase().contains("MIN(PRICE)"));
        assert!(result.node_sql.to_uppercase().contains("MAX(PRICE)"));
        assert!(result.merge_sql.to_uppercase().contains("MIN("));
        assert!(result.merge_sql.to_uppercase().contains("MAX("));
    }

    #[test]
    fn test_avg_decomposition() {
        let sql = "SELECT AVG(price) FROM orders";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        let node_upper = result.node_sql.to_uppercase();
        assert!(node_upper.contains("SUM(PRICE)"));
        assert!(node_upper.contains("COUNT(PRICE)"));
        assert!(!node_upper.contains("AVG"));
        assert!(result.merge_sql.contains("/"));
    }

    #[test]
    fn test_aggregate_with_group_by() {
        let sql = "SELECT region, SUM(price) FROM orders GROUP BY region";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        assert!(result.node_sql.to_uppercase().contains("GROUP BY"));
        assert!(result.merge_sql.to_uppercase().contains("GROUP BY"));
        assert!(result.node_sql.to_uppercase().contains("REGION"));
        assert!(result.merge_sql.to_uppercase().contains("REGION"));
    }

    #[test]
    fn test_aggregate_with_order_by() {
        let sql = "SELECT region, COUNT(*) FROM orders GROUP BY region ORDER BY region";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        assert!(!result.node_sql.to_uppercase().contains("ORDER BY"));
        assert!(result.merge_sql.to_uppercase().contains("ORDER BY"));
    }

    #[test]
    fn test_full_example_from_spec() {
        let sql = "SELECT region, AVG(price), COUNT(*) FROM orders GROUP BY region ORDER BY region";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);

        let node_upper = result.node_sql.to_uppercase();
        assert!(node_upper.contains("REGION"));
        assert!(node_upper.contains("SUM(PRICE)"));
        assert!(node_upper.contains("COUNT(PRICE)"));
        assert!(node_upper.contains("COUNT(*)"));
        assert!(node_upper.contains("GROUP BY"));
        assert!(!node_upper.contains("ORDER BY"));

        let merge_upper = result.merge_sql.to_uppercase();
        assert!(merge_upper.contains("REGION"));
        assert!(merge_upper.contains("/"));
        assert!(merge_upper.contains("SUM("));
        assert!(merge_upper.contains("GROUP BY"));
        assert!(merge_upper.contains("ORDER BY"));
        assert!(merge_upper.contains("_MERGED"));
    }

    #[test]
    fn test_user_alias_preserved() {
        let sql = "SELECT SUM(price) AS total FROM orders";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        assert!(result.merge_sql.to_uppercase().contains("AS TOTAL"));
    }

    #[test]
    fn test_avg_user_alias_preserved() {
        let sql = "SELECT AVG(price) AS avg_price FROM orders";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        assert!(result.merge_sql.to_uppercase().contains("AS AVG_PRICE"));
    }

    #[test]
    fn test_non_select_falls_back() {
        let sql = "INSERT INTO t VALUES (1, 2)";
        let result = decompose_query(sql).unwrap();
        assert!(!result.has_aggregations);
        assert_eq!(result.node_sql, sql);
    }

    #[test]
    fn test_invalid_sql_returns_error() {
        let sql = "NOT VALID SQL AT ALL %%%";
        let result = decompose_query(sql);
        assert!(result.is_err());
    }

    #[test]
    fn test_multiple_aggregates_same_type() {
        let sql = "SELECT SUM(a), SUM(b) FROM t";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        let node_upper = result.node_sql.to_uppercase();
        assert!(node_upper.contains("SUM(A)"));
        assert!(node_upper.contains("SUM(B)"));
    }

    #[test]
    fn test_where_clause_preserved_in_node() {
        let sql = "SELECT COUNT(*) FROM orders WHERE status = 'active'";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        assert!(result.node_sql.to_uppercase().contains("WHERE"));
        assert!(!result.merge_sql.to_uppercase().contains("WHERE"));
    }

    #[test]
    fn test_limit_and_offset() {
        let sql = "SELECT id FROM t ORDER BY id LIMIT 10 OFFSET 5";
        let result = decompose_query(sql).unwrap();
        assert!(!result.has_aggregations);
        // Node gets LIMIT (10 + 5) = 15, ORDER BY pushed down, no OFFSET
        assert!(result.node_sql.to_uppercase().contains("LIMIT"));
        assert!(result.node_sql.to_uppercase().contains("ORDER BY"));
        assert!(!result.node_sql.to_uppercase().contains("OFFSET"));
        // Merge applies ORDER BY + LIMIT + OFFSET for final result
        assert!(result.merge_sql.to_uppercase().contains("LIMIT"));
        assert!(result.merge_sql.to_uppercase().contains("OFFSET"));
        assert!(result.merge_sql.to_uppercase().contains("ORDER BY"));
    }

    #[test]
    fn test_limit_without_order_by() {
        let sql = "SELECT * FROM t LIMIT 100";
        let result = decompose_query(sql).unwrap();
        assert!(!result.has_aggregations);
        // LIMIT pushed down to node
        assert!(result.node_sql.to_uppercase().contains("LIMIT"));
        // Merge also applies LIMIT
        assert!(result.merge_sql.to_uppercase().contains("LIMIT"));
    }

    #[test]
    fn test_merge_references_merged_table() {
        let sql = "SELECT SUM(x) FROM t";
        let result = decompose_query(sql).unwrap();
        assert!(result.merge_sql.contains("_merged"));
    }

    #[test]
    fn test_node_preserves_from_clause() {
        let sql = "SELECT SUM(price) FROM orders";
        let result = decompose_query(sql).unwrap();
        assert!(result.node_sql.to_uppercase().contains("FROM ORDERS"));
    }

    #[test]
    fn test_avg_empty_table_no_division_by_zero() {
        let sql = "SELECT AVG(price) FROM orders";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);
        // The merge SQL should use NULLIF to prevent division by zero
        assert!(
            result.merge_sql.to_uppercase().contains("NULLIF"),
            "AVG merge should use NULLIF to prevent division by zero: {}",
            result.merge_sql,
        );
    }

    #[test]
    fn test_mixed_aggregate_and_non_aggregate() {
        let sql = "SELECT region, COUNT(*), MIN(price), MAX(price) FROM orders GROUP BY region";
        let result = decompose_query(sql).unwrap();
        assert!(result.has_aggregations);

        let node_upper = result.node_sql.to_uppercase();
        assert!(node_upper.contains("REGION"));
        assert!(node_upper.contains("COUNT(*)"));
        assert!(node_upper.contains("MIN(PRICE)"));
        assert!(node_upper.contains("MAX(PRICE)"));
        assert!(node_upper.contains("GROUP BY"));

        let merge_upper = result.merge_sql.to_uppercase();
        assert!(merge_upper.contains("REGION"));
        assert!(merge_upper.contains("SUM(")); // COUNT(*) becomes SUM(_count)
        assert!(merge_upper.contains("MIN("));
        assert!(merge_upper.contains("MAX("));
        assert!(merge_upper.contains("GROUP BY"));
    }
}
