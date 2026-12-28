// Run against the actual Trex engine. LOAD once, then exercise all six scalars.
#include <duckdb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void check(duckdb_connection conn, const char *sql, const char *expected) {
    duckdb_result result;
    if (duckdb_query(conn, sql, &result)) {
        fprintf(stderr, "%s\n", duckdb_result_error(&result));
        exit(1);
    }
    if (expected) {
        if (!duckdb_row_count(&result)) exit(1);
        for (idx_t row = 0; row < duckdb_row_count(&result); row++) {
            char *value = duckdb_value_varchar(&result, 0, row);
            if (!value || strcmp(value, expected)) {
                fprintf(stderr, "%s: expected %s, got %s\n", sql, expected, value ? value : "NULL");
                exit(1);
            }
            duckdb_free(value);
        }
    }
    duckdb_destroy_result(&result);
}

int main(void) {
    duckdb_config config;
    duckdb_database db;
    duckdb_connection conn;
    if (duckdb_create_config(&config) ||
        duckdb_set_config(config, "allow_unsigned_extensions", "true") ||
        duckdb_open_ext(NULL, &db, config, NULL) || duckdb_connect(db, &conn)) return 1;
    duckdb_destroy_config(&config);
    check(conn, "LOAD './build/debug/extension/sqlrender/sqlrender.trex'", NULL);
    check(conn, "SELECT length(trex_sqlrender_version())", "40");
    check(conn, "SELECT contains(trex_sqlrender_dialects(), 'duckdb')::int", "1");
    check(conn, "SELECT contains(trex_sqlrender_capabilities('hana','postgresql'),'Verified')::int", "1");
    check(conn, "SELECT trex_sqlrender_render('SELECT @id', '{\"id\":\"42\"}')", "SELECT 42");
    check(conn, "SELECT trex_sqlrender_split('SELECT 1;SELECT 2;')", "[\"SELECT 1\",\"SELECT 2\"]");
    check(conn, "SELECT trex_sqlrender_translate('SELECT TOP 10 * FROM t;', 'sql server', 'postgresql', '{}')",
          "SELECT * FROM t LIMIT 10;");
    check(conn, "SELECT trex_sqlrender_translate('SELECT * FROM $$SCHEMA$$.person WHERE person_id = ?',"
                " 'hana', target, '{\"schemaPlaceholders\":{\"SCHEMA\":\"cdm\"},"
                "\"paramStyle\":\"dollar\",\"paramTypes\":[\"number\"]}')"
                " FROM (VALUES ('duckdb'), ('postgresql')) t(target)",
          "SELECT * FROM \"cdm\".person WHERE person_id = $1");
    check(conn, "SELECT count(*) FROM range(10) t(i) WHERE trex_sqlrender_render('SELECT @id',"
                " '{\"id\":\"' || i || '\"}') = 'SELECT ' || i", "10");
    check(conn, "SELECT (trex_sqlrender_split(NULL) IS NULL)::int", "1");
    duckdb_disconnect(&conn);
    duckdb_close(&db);
}
