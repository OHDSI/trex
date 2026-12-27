// Synchronous pure translation. No SQL is executed and no database connection is used.
export function createSqlRender(dispatch) {
  function sqlRender(operation, args = []) {
    const result = JSON.parse(dispatch(JSON.stringify([operation, args])));
    if (result.Err) {
      throw Object.assign(new Error(result.Err.message), result.Err);
    }
    return result.Ok;
  }

  return Object.freeze({
    translateFrom: (sql, from, to, options = {}) =>
      sqlRender("translate", [sql, from, to, JSON.stringify(options)]),
    render: (sql, params = {}) =>
      sqlRender("render", [sql, JSON.stringify(params)]),
    split: (sql) => JSON.parse(sqlRender("split", [sql])),
    dialects: () => JSON.parse(sqlRender("dialects")),
    capabilities: (from, to) =>
      JSON.parse(sqlRender("capabilities", [from, to])),
    version: () => sqlRender("version"),
  });
}
