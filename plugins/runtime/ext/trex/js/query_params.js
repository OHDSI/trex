// The session pool binds strings, while the direct and streaming paths bind
// typed values. One bound JSON string plus a DuckDB cast works on both paths.
// Use e.g. WHERE concept_id = ANY($1) with [[1, 2, 3]].
function listType(values) {
  let type;
  let fractional = false;
  for (const value of values) {
    if (value === null) continue;
    if (type && type !== typeof value) {
      throw new TypeError("Array parameter elements must have the same type");
    }
    type = typeof value;
    if (type === "number") {
      if (
        !Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value))
      ) {
        throw new TypeError(
          "Array parameter contains a non-finite or unsafe number",
        );
      }
      fractional ||= !Number.isInteger(value);
    } else if (type !== "string" && type !== "boolean") {
      throw new TypeError(
        "Expected a flat array of numbers, strings or booleans",
      );
    }
  }
  if (type === "string") return "VARCHAR";
  if (type === "boolean") return "BOOLEAN";
  // Empty/all-null lists default to BIGINT for concept ID lookups.
  return fractional ? "DOUBLE" : "BIGINT";
}

// Only rewrite placeholders in SQL code, never literals, identifiers or comments.
function castLists(sql, types) {
  let position = 0;
  let result = "";
  let start = 0;
  for (let i = 0; i < sql.length;) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const escape = ch === "'" && /[eE]/.test(sql[i - 1] ?? "") &&
        !/\w/.test(sql[i - 2] ?? "");
      i++;
      while (i < sql.length) {
        if (escape && sql[i] === "\\") i += 2;
        else if (sql[i++] === ch) {
          if (sql[i] !== ch) break;
          i++;
        }
      }
    } else if (sql.startsWith("--", i)) {
      i = sql.indexOf("\n", i);
      if (i < 0) break;
    } else if (sql.startsWith("/*", i)) {
      let depth = 1;
      i += 2;
      while (depth && i < sql.length) {
        if (sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      }
    } else if (ch === "$" || ch === "?") {
      if (ch === "$" && /[\w$]/.test(sql[i - 1] ?? "")) {
        i++;
        continue;
      }
      const tag = ch === "$" &&
        /^\$(?:[a-zA-Z_]\w*)?\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) break;
        i = end + tag.length;
        continue;
      }
      const digits = /^\d+/.exec(sql.slice(i + 1))?.[0];
      if (ch === "$" && !digits) {
        i++;
        continue;
      }
      const index = digits ? Number(digits) - 1 : position++;
      const end = i + 1 + (digits?.length ?? 0);
      if (types[index]) {
        result += sql.slice(start, i) +
          `CAST(CAST(${sql.slice(i, end)} AS JSON) AS ${types[index]}[])`;
        start = end;
      }
      i = end;
    } else i++;
  }
  return result + sql.slice(start);
}

export function bindLists(sql, params) {
  if (!params.some(Array.isArray)) return { sql, params };
  const types = params.map((value) =>
    Array.isArray(value) ? listType(value) : null
  );
  return {
    sql: castLists(sql, types),
    params: params.map((value, i) => types[i] ? JSON.stringify(value) : value),
  };
}
