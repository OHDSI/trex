//! Decides whether a query over several tables can run shard by shard.
//!
//! Each shard only sees its own rows, so joins and subqueries are complete
//! only if matching rows are on the same node. For tables with partition
//! metadata this is checked. Tables without metadata are taken to be
//! co-located or replicated, as set up by whoever loaded them.

use std::collections::{BTreeSet, HashMap};
use std::ops::ControlFlow;

use sqlparser::ast::{
    BinaryOperator, Distinct, Expr, GroupByExpr, Ident, JoinConstraint, JoinOperator, Query,
    Select, SelectItem, SetExpr, TableFactor, TableWithJoins, Visit, Visitor, WindowType,
};

use crate::aggregation::{
    any_expr, column_name, has_window, is_grouped, is_row_wise, is_window, resolve_group_by,
    unsupported,
};

/// How a partitioned table is spread over the nodes.
#[derive(Debug, Clone, PartialEq)]
pub struct Partitioning {
    pub column: String,
    /// Equal schemes put equal partition values on the same node.
    pub scheme: String,
}

#[derive(Debug, Clone, Default)]
pub struct Shards {
    pub nodes: BTreeSet<String>,
    pub partitioning: Option<Partitioning>,
    /// Same schema and row count on every node, as for a replicated table.
    pub uniform: bool,
}

pub type Layout = HashMap<String, Shards>;

struct TableRef {
    /// Lower-case alias, or the table name without one.
    alias: String,
    table: String,
}

/// Collects base tables, leaving out CTE names and table functions.
#[derive(Default)]
struct Tables {
    refs: Vec<TableRef>,
    queries: Vec<Query>,
    /// Name, body and whether the body may refer to the name.
    ctes: Vec<(String, *const Query, bool)>,
    open: Vec<*const Query>,
}

impl Tables {
    fn add_ctes(&mut self, query: &Query) {
        for with in &query.with {
            for cte in &with.cte_tables {
                let name = cte.alias.name.value.to_lowercase();
                self.ctes.push((name, cte.query.as_ref(), with.recursive));
            }
        }
    }
}

impl Visitor for Tables {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<()> {
        self.queries.push(query.clone());
        self.open.push(query);
        self.add_ctes(query);
        ControlFlow::Continue(())
    }

    fn post_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
        self.open.pop();
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, factor: &TableFactor) -> ControlFlow<()> {
        let TableFactor::Table { name, alias, args: None, .. } = factor else {
            return ControlFlow::Continue(());
        };
        let Some(table) = name.0.last().map(|i| i.value.clone()) else {
            return ControlFlow::Continue(());
        };
        let lower = table.to_lowercase();
        // Inside its own body, a CTE name still means the table it hides.
        let is_cte = name.0.len() == 1
            && self.ctes.iter().any(|(cte, body, recursive)| {
                *cte == lower && (*recursive || !self.open.contains(body))
            });
        if !is_cte {
            self.refs.push(TableRef {
                alias: alias.as_ref().map(|a| a.name.value.to_lowercase()).unwrap_or(lower),
                table,
            });
        }
        ControlFlow::Continue(())
    }
}

fn tables_in<V: Visit>(node: &V) -> Tables {
    let mut tables = Tables::default();
    let _ = node.visit(&mut tables);
    tables
}

/// Names of the tables `query` reads, each once, in order of appearance.
pub fn base_tables(query: &Query) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for r in tables_in(query).refs {
        if !names.contains(&r.table) {
            names.push(r.table);
        }
    }
    names
}

/// The query runs on the nodes that hold `primary`; no other table may have
/// further shards elsewhere.
pub fn check_coverage(primary: &str, layout: &Layout) -> Result<(), String> {
    let Some(targets) = layout.get(primary).map(|s| &s.nodes) else {
        return Ok(());
    };
    let mut names: Vec<&String> = layout.keys().collect();
    names.sort();
    for name in names {
        let shards = &layout[name];
        let outside: Vec<&str> = shards.nodes.difference(targets).map(|n| n.as_str()).collect();
        if !outside.is_empty() && (shards.partitioning.is_some() || !shards.uniform) {
            return Err(unsupported(format!(
                "A query on '{primary}' and '{name}', which has more shards on {},",
                outside.join(", ")
            )));
        }
    }
    Ok(())
}

/// Check that `query` can run on each shard. Returns true if in addition all
/// rows of each of its groups are on one shard.
pub fn check_shard_local(query: &Query, primary: &str, layout: &Layout) -> Result<bool, String> {
    let check = Check { primary, layout };
    if query.with.iter().any(|w| w.recursive) {
        return Err(unsupported("A recursive query"));
    }
    match query.body.as_ref() {
        SetExpr::Select(select) => {
            check.select(query, select)?;
            Ok(check.groups_are_local(query, select))
        }
        SetExpr::Query(inner) if query.with.is_none() => check_shard_local(inner, primary, layout),
        body => check.set_operand(query, body).map(|_| false),
    }
}

struct Check<'a> {
    primary: &'a str,
    layout: &'a Layout,
}

impl Check<'_> {
    fn partitioning(&self, table: &str) -> Option<&Partitioning> {
        self.layout.get(table).and_then(|s| s.partitioning.as_ref())
    }

    fn has_partitioned<V: Visit>(&self, node: &V) -> bool {
        tables_in(node).refs.iter().any(|r| self.partitioning(&r.table).is_some())
    }

    /// The operands of a set operation are independent of each other.
    fn set_operand(&self, query: &Query, body: &SetExpr) -> Result<(), String> {
        match body {
            SetExpr::Select(select) => self.select(query, select),
            SetExpr::Query(inner) => self.set_operand(inner, &inner.body),
            SetExpr::SetOperation { left, right, .. } => {
                self.set_operand(query, left)?;
                self.set_operand(query, right)
            }
            _ => Err(unsupported("This query form")),
        }
    }

    fn select(&self, query: &Query, select: &Select) -> Result<(), String> {
        let mut tables = Tables::default();
        tables.add_ctes(query);
        let _ = query.with.visit(&mut tables);
        let _ = select.visit(&mut tables);

        if tables.refs.is_empty() || select.from.is_empty() {
            return Err(unsupported("A SELECT without a table"));
        }
        for nested in &tables.queries {
            if !is_row_wise(nested) && !self.nested_is_complete(nested) {
                return Err(unsupported(format!("The subquery ({nested})")));
            }
        }

        if let [TableWithJoins { relation: TableFactor::Derived { subquery, .. }, joins }] =
            select.from.as_slice()
        {
            if joins.is_empty() && tables_in(subquery).refs.len() == tables.refs.len() {
                return self.set_operand(subquery, &subquery.body);
            }
        }

        let partitioned: Vec<usize> = (0..tables.refs.len())
            .filter(|i| self.partitioning(&tables.refs[*i].table).is_some())
            .collect();
        let Some(&first) = partitioned.first() else {
            return Ok(());
        };
        if query.with.is_none() && !select.from.iter().any(|t| self.has_partitioned(t)) {
            return Err(unsupported(format!(
                "A subquery on partitioned table '{}' in a query on '{}'",
                tables.refs[first].table, self.primary
            )));
        }
        for from in &select.from {
            self.outer_joins(from)?;
        }

        let mut links = Links {
            check: self,
            refs: &tables.refs,
            derived: HashMap::new(),
            pairs: Vec::new(),
        };
        for cte in query.with.iter().flat_map(|w| &w.cte_tables) {
            links.pass_through(&cte.alias.name.value, &cte.query);
            let _ = cte.query.visit(&mut links);
        }
        links.select(select);
        let _ = select.visit(&mut links);

        let mut linked = BTreeSet::from([first]);
        loop {
            let before = linked.len();
            for (a, b) in &links.pairs {
                if linked.contains(a) || linked.contains(b) {
                    linked.extend([*a, *b]);
                }
            }
            if linked.len() == before {
                break;
            }
        }
        match partitioned.iter().find(|i| !linked.contains(i)) {
            None => Ok(()),
            Some(i) => Err(unsupported(format!(
                "A query on '{}' and '{}' that does not match rows on the partition columns of \
                 equally partitioned tables",
                tables.refs[first].table, tables.refs[*i].table
            ))),
        }
    }

    /// Rows of an unpartitioned table that an outer join keeps would be
    /// returned by every shard.
    fn outer_joins(&self, from: &TableWithJoins) -> Result<(), String> {
        let mut left = self.has_partitioned(&from.relation);
        for join in &from.joins {
            let right = self.has_partitioned(&join.relation);
            let (keeps_left, keeps_right) = match &join.join_operator {
                JoinOperator::LeftOuter(_)
                | JoinOperator::Semi(_)
                | JoinOperator::LeftSemi(_)
                | JoinOperator::Anti(_)
                | JoinOperator::LeftAnti(_) => (true, false),
                JoinOperator::RightOuter(_)
                | JoinOperator::RightSemi(_)
                | JoinOperator::RightAnti(_) => (false, true),
                JoinOperator::FullOuter(_) => (true, true),
                _ => (false, false),
            };
            if (keeps_left && !left && right) || (keeps_right && !right && left) {
                return Err(unsupported(
                    "An outer join that keeps all rows of an unpartitioned table",
                ));
            }
            left |= right;
        }
        Ok(())
    }

    /// A nested query that groups or limits is complete on each shard if it
    /// reads replicated tables only, or if its groups are on one shard.
    fn nested_is_complete(&self, query: &Query) -> bool {
        let replicated = tables_in(query).refs.iter().all(|r| {
            r.table != self.primary
                && self
                    .layout
                    .get(&r.table)
                    .is_some_and(|s| s.uniform && s.partitioning.is_none())
        });
        if replicated {
            return true;
        }
        let SetExpr::Select(select) = query.body.as_ref() else {
            return false;
        };
        self.is_correlated_on_key(select)
            || (query.limit.is_none()
                && query.offset.is_none()
                && query.fetch.is_none()
                && query.limit_by.is_empty()
                && select.top.is_none()
                && self.groups_are_local(query, select))
    }

    /// Columns whose equal values are on one shard, if the first table leads:
    /// all others only add to its rows.
    fn leading(&self, select: &Select) -> Option<Leading> {
        let first = select.from.first()?;
        let TableFactor::Table { name, alias, args: None, .. } = &first.relation else {
            return None;
        };
        let extends_first = select.from.iter().flat_map(|t| &t.joins).all(|j| {
            matches!(
                j.join_operator,
                JoinOperator::Inner(_)
                    | JoinOperator::LeftOuter(_)
                    | JoinOperator::CrossJoin
                    | JoinOperator::Semi(_)
                    | JoinOperator::LeftSemi(_)
                    | JoinOperator::Anti(_)
                    | JoinOperator::LeftAnti(_)
            )
        });
        if !extends_first {
            return None;
        }
        let table = &name.0.last()?.value;
        let alias = alias.as_ref().map_or(table, |a| &a.name.value).to_lowercase();
        let equalities: Vec<(Key, Key)> = select
            .from
            .iter()
            .flat_map(|t| &t.joins)
            .filter_map(|j| match &j.join_operator {
                JoinOperator::Inner(JoinConstraint::On(condition)) => Some(condition),
                _ => None,
            })
            .flat_map(conjuncts)
            .filter_map(equality)
            .filter_map(|(a, b)| Some((qualified(a)?, qualified(b)?)))
            .flat_map(|(a, b)| [(a.clone(), b.clone()), (b, a)])
            .collect();

        let mut keys: Vec<Key> = match self.partitioning(table) {
            Some(p) => vec![(alias.clone(), p.column.to_lowercase())],
            // Joining two tables without metadata relies on them being
            // co-located on the join columns, so groups on those are too.
            None => {
                let refs = tables_in(&select.from).refs;
                let shards = self.layout.get(table)?;
                equalities
                    .iter()
                    .filter(|(own, other)| {
                        own.0 == alias
                            && refs.iter().any(|r| {
                                r.alias == other.0
                                    && self.layout.get(&r.table).is_some_and(|s| {
                                        s.partitioning.is_none() && s.uniform == shards.uniform
                                    })
                            })
                    })
                    .map(|(own, _)| own.clone())
                    .collect()
            }
        };
        for (own, other) in &equalities {
            if keys.contains(own) && !keys.contains(other) {
                keys.push(other.clone());
            }
        }
        let only_table = select.from.len() == 1 && first.joins.is_empty();
        (!keys.is_empty()).then_some(Leading { keys, only_table })
    }

    fn groups_are_local(&self, query: &Query, select: &Select) -> bool {
        let Some(leading) = self.leading(select) else {
            return false;
        };
        let mut select = select.clone();
        if resolve_group_by(&mut select).is_err() {
            return false;
        }
        let grouped = is_grouped(&select, query);
        if !grouped && !has_window(&select, query) && select.distinct.is_none() {
            return false;
        }
        let groups_ok = !grouped
            || matches!(&select.group_by, GroupByExpr::Expressions(exprs, _)
                if exprs.iter().any(|e| leading.is_key(e)));
        let distinct_ok = match &select.distinct {
            None => true,
            Some(Distinct::On(exprs)) => exprs.iter().any(|e| leading.is_key(e)),
            Some(Distinct::Distinct) => select.projection.iter().any(|item| match item {
                SelectItem::UnnamedExpr(e) | SelectItem::ExprWithAlias { expr: e, .. } => {
                    leading.is_key(e)
                }
                _ => false,
            }),
        };
        let spans_shards = |e: &Expr| {
            is_window(e)
                && !matches!(e, Expr::Function(f) if matches!(&f.over,
                    Some(WindowType::WindowSpec(spec))
                        if spec.partition_by.iter().any(|e| leading.is_key(e))))
        };
        groups_ok
            && distinct_ok
            && !any_expr(&select.projection, &spans_shards)
            && !any_expr(&select.qualify, &spans_shards)
            && !any_expr(&query.order_by, &spans_shards)
    }

    /// WHERE <partition column> = <column of an outer query>
    fn is_correlated_on_key(&self, select: &Select) -> bool {
        let (Some(leading), Some(selection)) = (self.leading(select), &select.selection) else {
            return false;
        };
        let own: Vec<String> = tables_in(&select.from).refs.into_iter().map(|r| r.alias).collect();
        let is_outer = |e: &Expr| {
            matches!(e, Expr::CompoundIdentifier(ids)
                if !own.contains(&ids[ids.len() - 2].value.to_lowercase()))
        };
        conjuncts(selection).into_iter().filter_map(equality).any(|(a, b)| {
            (leading.is_key(a) && is_outer(b)) || (leading.is_key(b) && is_outer(a))
        })
    }
}

/// Lower-case table alias and column.
type Key = (String, String);

struct Leading {
    keys: Vec<Key>,
    only_table: bool,
}

impl Leading {
    fn is_key(&self, expr: &Expr) -> bool {
        match expr {
            Expr::Identifier(id) if self.only_table => {
                self.keys.iter().any(|(_, column)| id.value.eq_ignore_ascii_case(column))
            }
            _ => qualified(expr).is_some_and(|key| self.keys.contains(&key)),
        }
    }
}

fn qualified(expr: &Expr) -> Option<Key> {
    match expr {
        Expr::CompoundIdentifier(ids) => match ids.as_slice() {
            [.., table, column] => Some((table.value.to_lowercase(), column.value.to_lowercase())),
            _ => None,
        },
        _ => None,
    }
}

fn conjuncts(expr: &Expr) -> Vec<&Expr> {
    match expr {
        Expr::BinaryOp { left, op: BinaryOperator::And, right } => {
            let mut all = conjuncts(left);
            all.extend(conjuncts(right));
            all
        }
        Expr::Nested(inner) => conjuncts(inner),
        other => vec![other],
    }
}

fn equality(expr: &Expr) -> Option<(&Expr, &Expr)> {
    match expr {
        Expr::BinaryOp { left, op: BinaryOperator::Eq, right } => Some((left, right)),
        _ => None,
    }
}

/// Finds pairs of equally partitioned tables that are matched on their
/// partition columns.
struct Links<'a> {
    check: &'a Check<'a>,
    refs: &'a [TableRef],
    /// Alias of a derived table or CTE that keeps a table's partition column.
    derived: HashMap<String, usize>,
    pairs: Vec<(usize, usize)>,
}

impl Links<'_> {
    fn is_partition_column(&self, table: usize, column: &Ident) -> bool {
        self.check
            .partitioning(&self.refs[table].table)
            .is_some_and(|p| p.column.eq_ignore_ascii_case(&column.value))
    }

    /// The table whose partition column `expr` is, if that is unambiguous.
    fn resolve(&self, expr: &Expr) -> Option<usize> {
        let column = column_name(expr)?;
        let all = 0..self.refs.len();
        let found: Vec<usize> = match expr {
            Expr::CompoundIdentifier(ids) => {
                let table = ids[ids.len() - 2].value.to_lowercase();
                all.filter(|i| self.refs[*i].alias == table)
                    .chain(self.derived.get(&table).copied())
                    .collect()
            }
            _ => all.filter(|i| self.is_partition_column(*i, column)).collect(),
        };
        match found.as_slice() {
            [one] if self.is_partition_column(*one, column) => Some(*one),
            _ => None,
        }
    }

    fn link(&mut self, a: Option<usize>, b: Option<usize>) {
        let (Some(a), Some(b)) = (a, b) else {
            return;
        };
        let scheme =
            |i: usize| self.check.partitioning(&self.refs[i].table).map(|p| p.scheme.as_str());
        if a != b && scheme(a) == scheme(b) {
            self.pairs.push((a, b));
        }
    }

    fn condition(&mut self, condition: &Expr) {
        for expr in conjuncts(condition) {
            if let Some((a, b)) = equality(expr) {
                self.link(self.resolve(a), self.resolve(b));
            }
            // NOT IN depends on NULLs in any shard, so it does not link.
            if let Expr::InSubquery { expr, subquery, negated: false } = expr {
                if let SetExpr::Select(select) = subquery.body.as_ref() {
                    if let [SelectItem::UnnamedExpr(column)
                    | SelectItem::ExprWithAlias { expr: column, .. }] = select.projection.as_slice()
                    {
                        self.link(self.resolve(expr), self.resolve(column));
                    }
                }
            }
        }
    }

    /// Record `alias` if `query` returns the partition column of its only
    /// table under the same name.
    fn pass_through(&mut self, alias: &str, query: &Query) {
        let SetExpr::Select(select) = query.body.as_ref() else {
            return;
        };
        let inner = tables_in(query).refs;
        let [only] = inner.as_slice() else {
            return;
        };
        let same: Vec<usize> = (0..self.refs.len())
            .filter(|i| self.refs[*i].alias == only.alias && self.refs[*i].table == only.table)
            .collect();
        let [index] = same.as_slice() else {
            return;
        };
        let keeps_column = select.projection.iter().any(|item| match item {
            SelectItem::Wildcard(o) => o.opt_replace.is_none() && o.opt_rename.is_none(),
            SelectItem::UnnamedExpr(e) => {
                column_name(e).is_some_and(|c| self.is_partition_column(*index, c))
            }
            _ => false,
        });
        if keeps_column {
            self.derived.insert(alias.to_lowercase(), *index);
        }
    }

    fn relation(&mut self, factor: &TableFactor) {
        match factor {
            TableFactor::Derived { subquery, alias: Some(alias), .. } => {
                self.pass_through(&alias.name.value, subquery)
            }
            TableFactor::Table { name, alias: Some(alias), args: None, .. } => {
                let cte = name.0.last().and_then(|n| self.derived.get(&n.value.to_lowercase()));
                if let Some(index) = cte.copied() {
                    self.derived.insert(alias.name.value.to_lowercase(), index);
                }
            }
            TableFactor::NestedJoin { table_with_joins, .. } => self.from(table_with_joins),
            _ => {}
        }
    }

    fn from(&mut self, from: &TableWithJoins) {
        self.relation(&from.relation);
        let mut left = self.tables_of(&from.relation);
        for join in &from.joins {
            self.relation(&join.relation);
            let right = self.tables_of(&join.relation);
            match &join.join_operator {
                JoinOperator::Inner(c)
                | JoinOperator::LeftOuter(c)
                | JoinOperator::RightOuter(c)
                | JoinOperator::FullOuter(c)
                | JoinOperator::Semi(c)
                | JoinOperator::LeftSemi(c)
                | JoinOperator::RightSemi(c)
                | JoinOperator::Anti(c)
                | JoinOperator::LeftAnti(c)
                | JoinOperator::RightAnti(c) => match c {
                    JoinConstraint::On(condition) => self.condition(condition),
                    JoinConstraint::Using(columns) => {
                        for column in columns {
                            let find = |side: &[usize]| {
                                side.iter().copied().find(|i| self.is_partition_column(*i, column))
                            };
                            let (a, b) = (find(&left), find(&right));
                            self.link(a, b);
                        }
                    }
                    _ => {}
                },
                _ => {}
            }
            left.extend(right);
        }
    }

    /// The table a relation names directly.
    fn tables_of(&self, factor: &TableFactor) -> Vec<usize> {
        let TableFactor::Table { name, alias, args: None, .. } = factor else {
            return Vec::new();
        };
        let Some(table) = name.0.last() else {
            return Vec::new();
        };
        let alias = alias.as_ref().map_or(&table.value, |a| &a.name.value).to_lowercase();
        let found: Vec<usize> = (0..self.refs.len())
            .filter(|i| self.refs[*i].alias == alias && self.refs[*i].table == table.value)
            .collect();
        if found.len() == 1 {
            found
        } else {
            Vec::new()
        }
    }

    fn select(&mut self, select: &Select) {
        for from in &select.from {
            self.from(from);
        }
        if let Some(condition) = &select.selection {
            self.condition(condition);
        }
    }
}

impl Visitor for Links<'_> {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<()> {
        if let SetExpr::Select(select) = query.body.as_ref() {
            self.select(select);
        }
        ControlFlow::Continue(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlparser::ast::Statement;
    use sqlparser::dialect::GenericDialect;
    use sqlparser::parser::Parser;

    fn query(sql: &str) -> Query {
        match Parser::parse_sql(&GenericDialect {}, sql).unwrap().remove(0) {
            Statement::Query(q) => *q,
            other => panic!("not a query: {other}"),
        }
    }

    /// `orders` and `customers` are hash-partitioned alike, `items` is not;
    /// `dim` looks replicated, `raw` has shards without metadata.
    fn layout() -> Layout {
        let nodes: BTreeSet<String> = ["a", "b"].map(String::from).into();
        let part = |column: &str, scheme: &str| Shards {
            nodes: nodes.clone(),
            partitioning: Some(Partitioning { column: column.into(), scheme: scheme.into() }),
            uniform: false,
        };
        HashMap::from([
            ("orders".into(), part("customer_id", "hash2")),
            ("customers".into(), part("id", "hash2")),
            ("items".into(), part("sku", "hash3")),
            ("dim".into(), Shards { nodes: nodes.clone(), partitioning: None, uniform: true }),
            ("raw".into(), Shards { nodes, partitioning: None, uniform: false }),
        ])
    }

    fn check(sql: &str) -> Result<bool, String> {
        let q = query(sql);
        let primary = base_tables(&q)[0].clone();
        check_shard_local(&q, &primary, &layout())
    }

    #[test]
    fn base_tables_skip_ctes_and_functions() {
        let names = |sql| base_tables(&query(sql));
        assert_eq!(names("SELECT * FROM a JOIN x.b ON a.i = b.i, a AS a2"), ["a", "b"]);
        assert_eq!(names("WITH c AS (SELECT * FROM t) SELECT * FROM c"), ["t"]);
        assert_eq!(names("WITH t AS (SELECT * FROM t) SELECT * FROM t"), ["t"]);
        assert!(names("SELECT * FROM range(10) r").is_empty());
        assert_eq!(names("SELECT 1 WHERE EXISTS (SELECT 1 FROM t)"), ["t"]);
    }

    #[test]
    fn co_located_and_replicated_queries_run_on_each_shard() {
        for sql in [
            "SELECT * FROM orders",
            "SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id",
            "SELECT * FROM orders JOIN customers ON customer_id = customers.id AND amount > 1",
            "SELECT * FROM customers c LEFT JOIN orders o ON c.id = o.customer_id",
            "SELECT * FROM orders o, customers c WHERE o.customer_id = c.id",
            "SELECT * FROM orders o JOIN (SELECT id, name FROM customers) c ON o.customer_id = c.id",
            "SELECT * FROM orders WHERE customer_id IN (SELECT id FROM customers)",
            "SELECT * FROM orders o WHERE EXISTS (SELECT 1 FROM customers c WHERE c.id = o.customer_id)",
            "SELECT * FROM orders o JOIN orders p ON o.customer_id = p.customer_id",
            "SELECT * FROM orders o JOIN dim d ON o.region = d.id",
            "SELECT * FROM orders o LEFT JOIN dim d ON o.region = d.id",
            "SELECT * FROM orders WHERE amount > (SELECT avg(x) FROM dim)",
            "SELECT * FROM raw JOIN dim ON raw.i = dim.i",
            "SELECT * FROM raw a JOIN raw b ON a.i = b.i",
            "SELECT * FROM orders UNION ALL SELECT * FROM items",
            "SELECT count(*) FROM (SELECT 1 FROM orders UNION ALL SELECT 1 FROM items) u",
            "WITH c AS (SELECT * FROM customers) SELECT * FROM orders o JOIN c ON o.customer_id = c.id",
            "SELECT * FROM (SELECT customer_id, count(*) n FROM orders GROUP BY customer_id) WHERE n > 3",
            "SELECT * FROM customers c WHERE 5 < (SELECT max(amount) FROM orders o WHERE o.customer_id = c.id)",
        ] {
            assert!(check(sql).is_ok(), "{sql}: {:?}", check(sql));
        }
    }

    #[test]
    fn queries_across_shards_are_an_error() {
        for sql in [
            "SELECT * FROM orders o JOIN items i ON o.sku = i.sku",
            "SELECT * FROM orders o JOIN customers c ON o.id = c.id",
            "SELECT * FROM orders o JOIN customers c ON o.customer_id < c.id",
            "SELECT * FROM orders CROSS JOIN customers",
            "SELECT * FROM orders o JOIN orders p ON o.id = p.parent_id",
            "SELECT * FROM orders WHERE customer_id NOT IN (SELECT id FROM customers)",
            "SELECT * FROM dim LEFT JOIN orders ON orders.region = dim.id",
            "SELECT * FROM dim WHERE id IN (SELECT region FROM orders)",
            "SELECT * FROM orders WHERE amount > (SELECT avg(amount) FROM orders)",
            "SELECT * FROM raw WHERE x > (SELECT avg(x) FROM raw)",
            "SELECT count(*) FROM (SELECT DISTINCT region FROM orders) s",
            "SELECT count(*) FROM (SELECT * FROM raw LIMIT 5) s",
        ] {
            assert!(check(sql).is_err(), "{sql}");
        }
    }

    #[test]
    fn groups_on_the_partition_column_are_local() {
        for sql in [
            "SELECT customer_id, median(amount) FROM orders GROUP BY customer_id",
            "SELECT customer_id, count(*) FROM orders GROUP BY 1",
            "SELECT DISTINCT customer_id, region FROM orders",
            "SELECT row_number() OVER (PARTITION BY customer_id ORDER BY id) FROM orders",
            "SELECT o.customer_id, count(*) FROM orders o JOIN customers c ON o.customer_id = c.id GROUP BY o.customer_id",
            "SELECT rank() OVER (PARTITION BY c.id) FROM orders o JOIN customers c ON o.customer_id = c.id",
            "SELECT rank() OVER (PARTITION BY a.i) FROM raw a JOIN raw b ON a.i = b.i",
        ] {
            assert_eq!(check(sql), Ok(true), "{sql}");
        }
        for sql in [
            "SELECT region, count(*) FROM orders GROUP BY region",
            "SELECT DISTINCT region FROM orders",
            "SELECT customer_id, rank() OVER (ORDER BY count(*)) FROM orders GROUP BY customer_id",
            "SELECT i, count(*) FROM raw GROUP BY i",
            "SELECT rank() OVER (PARTITION BY raw.i) FROM raw JOIN dim ON raw.i = dim.i",
        ] {
            assert_eq!(check(sql), Ok(false), "{sql}");
        }
    }

    #[test]
    fn coverage_requires_all_shards_on_the_target_nodes() {
        let mut layout = layout();
        let one: BTreeSet<String> = ["a".to_string()].into();
        layout.insert("local".into(), Shards { nodes: one, partitioning: None, uniform: true });
        layout.retain(|k, _| k == "local" || k == "dim");
        assert!(check_coverage("local", &layout).is_ok());
        layout.insert("raw".into(), self::layout()["raw"].clone());
        assert!(check_coverage("local", &layout).unwrap_err().contains("'raw'"));
        assert!(check_coverage("raw", &layout).is_ok());
    }
}
