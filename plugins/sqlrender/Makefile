.PHONY: clean clean_all test smoke

PROJ_DIR := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))

# V2 C API extension (sqlrender_init_c_api_v2). The V2 API has no stable surface,
# so DuckDB only loads C_STRUCT_UNSTABLE builds pinned to its exact version.
USE_UNSTABLE_C_API=1
CAPI_VERSION=2

# Extension configuration
EXTENSION_NAME=sqlrender
MINIMUM_DUCKDB_VERSION=v2.0.0
TARGET_DUCKDB_VERSION=v2.0.0
DUCKDB_TEST_VERSION=v2.0.0

all: configure debug

# Include makefiles from DuckDB
include ../extension-ci-tools/makefiles/c_api_extensions/base.Makefile
include ../extension-ci-tools/makefiles/c_api_extensions/rust.Makefile

configure: venv platform extension_version

debug: build_extension_library_debug build_extension_with_metadata_debug
release: build_extension_library_release build_extension_with_metadata_release

test: debug
	cargo test --locked -- --include-ignored

TREXSQL_DIR ?= /tmp/trexsql
smoke: test
	$(CC) -I$(TREXSQL_DIR) -L$(TREXSQL_DIR) -Wl,-rpath,$(TREXSQL_DIR) tests/smoke.c -ltrexsql -o build/sqlrender-smoke
	./build/sqlrender-smoke

clean: clean_build clean_rust
clean_all: clean_configure clean
