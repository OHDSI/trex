//! Small lexical helpers for SQL text: parameters, keywords and command tags.

/// Byte ranges of `sql` outside quotes and comments, following the engine's lexer.
fn code_ranges(sql: &str) -> Vec<(usize, usize)> {
    let b = sql.as_bytes();
    let is_ident = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80;
    let mut ranges = Vec::new();
    let (mut start, mut i) = (0, 0);
    while i < b.len() {
        let end = match b[i] {
            b'\'' => {
                let escapes = i > 0 && matches!(b[i - 1], b'e' | b'E') && (i < 2 || !is_ident(b[i - 2]));
                quoted_end(b, i, escapes)
            }
            b'"' => quoted_end(b, i, false),
            b'-' if b.get(i + 1) == Some(&b'-') => {
                b[i..].iter().position(|c| matches!(c, b'\n' | b'\r')).map_or(b.len(), |n| i + n)
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                let (mut depth, mut j) = (1, i + 2);
                while depth > 0 && j < b.len() {
                    match &b[j..(j + 2).min(b.len())] {
                        b"/*" => (depth, j) = (depth + 1, j + 2),
                        b"*/" => (depth, j) = (depth - 1, j + 2),
                        _ => j += 1,
                    }
                }
                j
            }
            b'$' if i == 0 || !is_ident(b[i - 1]) => {
                let tag = b[i + 1..].iter().take_while(|c| is_ident(**c) && **c != b'$').count();
                let close = i + 1 + tag;
                let digit = b.get(i + 1).is_some_and(|c| c.is_ascii_digit());
                if digit || b.get(close) != Some(&b'$') {
                    i += 1;
                    continue;
                }
                let body = close + 1;
                sql[body..].find(&sql[i..body]).map_or(b.len(), |n| body + n + (body - i))
            }
            _ => {
                i += 1;
                continue;
            }
        };
        ranges.push((start, i));
        start = end;
        i = end;
    }
    ranges.push((start, b.len()));
    ranges
}

fn quoted_end(b: &[u8], open: usize, escapes: bool) -> usize {
    let mut i = open + 1;
    while i < b.len() {
        if escapes && b[i] == b'\\' {
            i += 2;
        } else if b[i] != b[open] {
            i += 1;
        } else if b.get(i + 1) == Some(&b[open]) {
            i += 2;
        } else {
            return i + 1;
        }
    }
    b.len()
}

/// Positions and numbers of the parameters (`$1`, or `?` counted from the left).
fn parameter_tokens(sql: &str) -> Vec<(usize, usize, usize)> {
    let b = sql.as_bytes();
    let mut tokens = Vec::new();
    let mut anonymous = 0;
    for (start, end) in code_ranges(sql) {
        let mut i = start;
        while i < end {
            let digits = b[i + 1..end].iter().take_while(|c| c.is_ascii_digit()).count();
            let in_word = i > 0 && (b[i - 1].is_ascii_alphanumeric() || matches!(b[i - 1], b'_' | b'$') || b[i - 1] >= 0x80);
            let number = sql.get(i + 1..i + 1 + digits).and_then(|n| n.parse::<usize>().ok());
            match (b[i], number) {
                (b'$', Some(n)) if !in_word && (1..=65535).contains(&n) => tokens.push((i, i + 1 + digits, n)),
                (b'?', None) => {
                    anonymous += 1;
                    tokens.push((i, i + 1, anonymous));
                }
                _ => {}
            }
            i += 1;
        }
    }
    tokens
}

/// Distinct parameter numbers used by `sql`, ascending.
pub(crate) fn parameters(sql: &str) -> Vec<usize> {
    let mut numbers: Vec<usize> = parameter_tokens(sql).into_iter().map(|t| t.2).collect();
    numbers.sort_unstable();
    numbers.dedup();
    numbers
}

/// `sql` with every parameter replaced by what `f` returns for its number.
pub(crate) fn replace_parameters(sql: &str, mut f: impl FnMut(usize) -> String) -> String {
    let mut out = String::with_capacity(sql.len() + 32);
    let mut at = 0;
    for (start, end, number) in parameter_tokens(sql) {
        out.push_str(&sql[at..start]);
        out.push_str(&f(number));
        at = end;
    }
    out.push_str(&sql[at..]);
    out
}

/// Lower-case words of `sql` outside quotes and comments.
pub(crate) fn words(sql: &str) -> Vec<String> {
    code_ranges(sql)
        .into_iter()
        .flat_map(|(start, end)| {
            sql[start..end]
                .split(|c: char| !(c.is_alphanumeric() || c == '_'))
                .filter(|w| !w.is_empty())
                .map(str::to_lowercase)
        })
        .collect()
}

const DML: &[&str] = &["insert", "update", "delete", "merge"];

/// The statement's command: its first keyword, or the DML keyword after a WITH.
fn command(words: &[String]) -> &str {
    let first = words.first().map(String::as_str).unwrap_or("");
    if first != "with" {
        return first;
    }
    words.iter().map(String::as_str).find(|w| DML.contains(w)).unwrap_or("select")
}

/// True for statements DESCRIBE accepts.
pub(crate) fn is_query(sql: &str) -> bool {
    matches!(command(&words(sql)), "select" | "from" | "values" | "table" | "pivot" | "unpivot")
}

/// True when the statement's result is rows rather than a status.
pub(crate) fn returns_rows(sql: &str) -> bool {
    let words = words(sql);
    let command = command(&words);
    is_query(sql)
        || matches!(command, "show" | "describe" | "desc" | "summarize" | "explain" | "pragma" | "call")
        || (DML.contains(&command) && words.iter().any(|w| w == "returning"))
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum Transaction {
    Begin,
    Commit,
    Rollback,
}

/// The transaction control statement `sql` is, if any.
pub(crate) fn transaction(sql: &str) -> Option<Transaction> {
    match statements(sql).as_slice() {
        [statement] => control(statement),
        _ => None,
    }
}

/// The last transaction control statement in a text of several statements.
pub(crate) fn last_transaction(sql: &str) -> Option<Transaction> {
    statements(sql).iter().rev().find_map(|statement| control(statement))
}

/// The non-empty statements of `sql`, split at every `;`.
fn statements(sql: &str) -> Vec<&str> {
    let mut statements = Vec::new();
    let mut at = 0;
    for (start, end) in code_ranges(sql) {
        for (i, _) in sql[start..end].match_indices(';') {
            statements.push(&sql[at..start + i]);
            at = start + i + 1;
        }
    }
    statements.push(&sql[at..]);
    statements.retain(|s| !words(s).is_empty());
    statements
}

fn control(statement: &str) -> Option<Transaction> {
    let words = words(statement);
    match (words.first().map(String::as_str)?, words.get(1).map(String::as_str)) {
        ("begin", _) | ("start", Some("transaction")) => Some(Transaction::Begin),
        ("commit", _) | ("end", _) => Some(Transaction::Commit),
        ("rollback", None | Some("transaction" | "work")) | ("abort", _) => Some(Transaction::Rollback),
        _ => None,
    }
}

pub(crate) fn is_deallocate_all(sql: &str) -> bool {
    matches!(words(sql).as_slice(), [first, .., last] if first == "deallocate" && last == "all")
}

/// Command tag without its row count: `INSERT`, `CREATE TABLE`, `SET`, ...
pub(crate) fn command_tag(sql: &str) -> String {
    let words = words(sql);
    let command = command(&words);
    let mut tag = command.to_uppercase();
    if matches!(command, "create" | "drop" | "alter") {
        const KINDS: &[&str] =
            &["table", "view", "schema", "sequence", "type", "index", "macro", "function", "database", "secret"];
        if let Some(kind) = words.iter().skip(1).take(6).find(|w| KINDS.contains(&w.as_str())) {
            tag = format!("{tag} {}", kind.to_uppercase());
        }
    }
    tag
}

/// True when the tag carries the number of affected rows.
pub(crate) fn counts_rows(tag: &str) -> bool {
    matches!(tag, "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "COPY")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mark(sql: &str) -> String {
        replace_parameters(sql, |n| format!("<{n}>"))
    }

    #[test]
    fn parameters_are_found_only_in_code() {
        assert_eq!(mark("select $1, $12::int, f($2)"), "select <1>, <12>::int, f(<2>)");
        for unchanged in [
            "select '$1', \"$1\", 'it''s $1'",
            "select 1 -- $1",
            "select /* $1 /* $2 */ $3 */ 1",
            "select $$ $1 $$, $tag$ $1 $$ $tag$",
            r"select E'\' $1 '",
            "select a$1, é$1",
            "select '$1",
            "select $$ $1",
        ] {
            assert_eq!(mark(unchanged), unchanged);
        }
        assert_eq!(mark("select 1 -- $1\n, $2"), "select 1 -- $1\n, <2>");
        assert_eq!(mark(r"select type'\', $1"), r"select type'\', <1>");
        assert_eq!(mark("select '日本', $1, '日'"), "select '日本', <1>, '日'");
        assert_eq!(mark("select ?, ? where '?' = ?"), "select <1>, <2> where '?' = <3>");
        assert_eq!(parameters("select $3, $1, $3"), vec![1, 3]);
    }

    #[test]
    fn statements_that_return_rows() {
        for sql in [
            "select 1",
            "/* c */ WITH q AS (select 1) SELECT * FROM q",
            "(select 1)",
            "from t",
            "values (1)",
            "show tables",
            "insert into t values (1) RETURNING *",
            "with q as (select 1) delete from t returning i",
        ] {
            assert!(returns_rows(sql), "{sql}");
        }
        for sql in [
            "insert into t values ('returning')",
            "with q as (select 1) insert into t select * from q",
            "create table returning_t (i int)",
            "begin",
            "set threads = 1",
            "use db",
        ] {
            assert!(!returns_rows(sql), "{sql}");
        }
    }

    #[test]
    fn command_tags() {
        for (sql, tag) in [
            ("insert into t values (1)", "INSERT"),
            ("with q as (select 1) update t set i = 1", "UPDATE"),
            ("-- note\ncreate or replace temp table t (i int)", "CREATE TABLE"),
            ("drop view v", "DROP VIEW"),
            ("SET threads = 1", "SET"),
        ] {
            assert_eq!(command_tag(sql), tag, "{sql}");
        }
    }

    #[test]
    fn transaction_control() {
        assert_eq!(transaction("BEGIN;"), Some(Transaction::Begin));
        assert_eq!(transaction("start transaction"), Some(Transaction::Begin));
        assert_eq!(transaction("/* x */ commit"), Some(Transaction::Commit));
        assert_eq!(transaction("rollback"), Some(Transaction::Rollback));
        assert_eq!(transaction("rollback to savepoint a"), None);
        assert_eq!(transaction("select 1"), None);
        assert_eq!(transaction("begin; select ';'; commit"), None);
        assert_eq!(last_transaction("begin; select ';'; commit; select 1"), Some(Transaction::Commit));
        assert_eq!(last_transaction("begin; insert into t values (';rollback;')"), Some(Transaction::Begin));
        assert!(is_deallocate_all("DEALLOCATE PREPARE ALL;"));
        assert!(!is_deallocate_all("deallocate \"all\""));
    }
}
