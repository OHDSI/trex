//! The `_config` ATTACH of `DATABASE_URL` without the password in its path: `duckdb_databases()` shows every
//! attached database's path to any SQL user. The password goes into a postgres secret that is dropped once the
//! catalog is attached (it keeps the connection string it built): left in place, any SQL user could name it in an
//! ATTACH to another host, which would then be sent the password.

/// The secret `_config` is attached with, for the duration of the ATTACH.
pub const SECRET_NAME: &str = "__trex_config_password";

/// `conninfo` without its password, in libpq keyword/value form, and the password. `conninfo` is a libpq URI
/// (`postgres[ql]://user:password@host:port/db?param=value`) or keyword/value string. `None` when it has no password
/// or cannot be read, so it is attached as it is.
pub fn split_password(conninfo: &str) -> Option<(String, String)> {
    let pairs = if let Some(rest) =
        conninfo.strip_prefix("postgresql://").or_else(|| conninfo.strip_prefix("postgres://"))
    {
        uri_pairs(rest)?
    } else {
        keyword_pairs(conninfo)?
    };
    let mut password = None;
    let mut kept = Vec::new();
    for (key, value) in pairs {
        if key == "password" {
            password = Some(value);
        } else {
            kept.push(format!("{key}={}", quote(&value)));
        }
    }
    let password = password.filter(|p| !p.is_empty())?;
    Some((kept.join(" "), password))
}

/// A libpq keyword value: quoted, with `\` and `'` backslash-escaped.
fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// `%XX` decoded, as libpq decodes the parts of a URI.
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The keyword/value pairs of a URI after its scheme: `[user[:password]@][host[:port][,...]][/dbname][?k=v&...]`.
fn uri_pairs(rest: &str) -> Option<Vec<(String, String)>> {
    let (rest, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (authority, dbname) = rest.split_once('/').unwrap_or((rest, ""));
    let (userinfo, hosts) = match authority.rfind('@') {
        Some(at) => (Some(&authority[..at]), &authority[at + 1..]),
        None => (None, authority),
    };
    let mut pairs = Vec::new();
    if let Some(userinfo) = userinfo {
        let (user, password) = userinfo.split_once(':').unwrap_or((userinfo, ""));
        if !user.is_empty() {
            pairs.push(("user".to_owned(), percent_decode(user)?));
        }
        if !password.is_empty() {
            pairs.push(("password".to_owned(), percent_decode(password)?));
        }
    }
    if !hosts.is_empty() {
        let mut host_list = Vec::new();
        let mut port_list = Vec::new();
        for spec in hosts.split(',') {
            // An IPv6 address is bracketed: [::1]:5432.
            let (host, port) = if let Some(inner) = spec.strip_prefix('[') {
                let (host, after) = inner.split_once(']')?;
                (host, after.strip_prefix(':').unwrap_or(""))
            } else {
                spec.split_once(':').unwrap_or((spec, ""))
            };
            host_list.push(percent_decode(host)?);
            port_list.push(port.to_owned());
        }
        pairs.push(("host".to_owned(), host_list.join(",")));
        if port_list.iter().any(|port| !port.is_empty()) {
            pairs.push(("port".to_owned(), port_list.join(",")));
        }
    }
    if !dbname.is_empty() {
        pairs.push(("dbname".to_owned(), percent_decode(dbname)?));
    }
    for param in query.split('&').filter(|param| !param.is_empty()) {
        let (key, value) = param.split_once('=')?;
        pairs.push((percent_decode(key)?, percent_decode(value)?));
    }
    Some(pairs)
}

/// The pairs of a keyword/value string: `key = value`, a value quoted with `'` (backslash escapes) or ending at
/// whitespace.
fn keyword_pairs(conninfo: &str) -> Option<Vec<(String, String)>> {
    let mut pairs = Vec::new();
    let mut chars = conninfo.chars().peekable();
    loop {
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        if chars.peek().is_none() {
            return Some(pairs);
        }
        let mut key = String::new();
        while let Some(c) = chars.next_if(|c| *c != '=' && !c.is_whitespace()) {
            key.push(c);
        }
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        chars.next_if_eq(&'=')?;
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        let mut value = String::new();
        if chars.next_if_eq(&'\'').is_some() {
            loop {
                match chars.next()? {
                    '\'' => break,
                    '\\' => value.push(chars.next()?),
                    c => value.push(c),
                }
            }
        } else {
            while let Some(c) = chars.next_if(|c| !c.is_whitespace()) {
                value.push(c);
            }
        }
        if key.is_empty() {
            return None;
        }
        pairs.push((key, value));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split(conninfo: &str) -> Option<(String, String)> {
        split_password(conninfo)
    }

    #[test]
    fn uri_becomes_keywords_without_the_password() {
        assert_eq!(
            split("postgres://trex:S3cret@db.example:5432/trexdb?sslmode=require"),
            Some((
                "user='trex' host='db.example' port='5432' dbname='trexdb' sslmode='require'".to_owned(),
                "S3cret".to_owned()
            ))
        );
        assert_eq!(
            split("postgresql://u%40x:p%3Aw%2F%40d@h/db"),
            Some(("user='u@x' host='h' dbname='db'".to_owned(), "p:w/@d".to_owned()))
        );
        assert_eq!(
            split("postgres://u:pw@[::1]:5433,h2/db"),
            Some(("user='u' host='::1,h2' port='5433,' dbname='db'".to_owned(), "pw".to_owned()))
        );
        // The last '@' ends the userinfo, as a raw '@' in a password is common.
        assert_eq!(split("postgres://u:p@w@h/db").map(|(_, p)| p), Some("p@w".to_owned()));
    }

    #[test]
    fn keyword_form_keeps_everything_but_the_password() {
        assert_eq!(
            split("host=h port=5432 dbname=db user=u password='it\\'s secret' sslmode = require"),
            Some((
                "host='h' port='5432' dbname='db' user='u' sslmode='require'".to_owned(),
                "it's secret".to_owned()
            ))
        );
    }

    #[test]
    fn without_a_readable_password_it_is_attached_as_is() {
        assert_eq!(split("postgres://u@h/db"), None);
        assert_eq!(split("host=h user=u"), None);
        assert_eq!(split("postgres://u:pw@h/db?broken"), None);
        assert_eq!(split("postgres://u:%zz@h/db"), None);
        assert_eq!(split("host=h password='unterminated"), None);
    }

    #[test]
    fn values_are_quoted_for_libpq() {
        assert_eq!(quote(r"a b'c\d"), r"'a b\'c\\d'");
        let (conninfo, _) = split("postgres://u:pw@h/db?options=-c%20search_path%3Dx").unwrap();
        assert_eq!(conninfo, "user='u' host='h' dbname='db' options='-c search_path=x'");
    }
}
