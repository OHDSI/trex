"""Minimal trexsql connection over the libtrexsql C API, loaded with ctypes.

execute() mirrors duckdb.DuckDBPyConnection.execute(sql).fetchall(): every
statement runs in order, the last one's rows come back as a list of tuples
holding the Python values the duckdb wheel produces, and errors raise
RuntimeError with the engine's message.
"""

import ctypes
import datetime
import decimal
import uuid

_SUCCESS = 0

_BOOLEAN = 1
_TINYINT = 2
_SMALLINT = 3
_INTEGER = 4
_BIGINT = 5
_UTINYINT = 6
_USMALLINT = 7
_UINTEGER = 8
_UBIGINT = 9
_FLOAT = 10
_DOUBLE = 11
_TIMESTAMP = 12
_DATE = 13
_TIME = 14
_INTERVAL = 15
_HUGEINT = 16
_VARCHAR = 17
_BLOB = 18
_DECIMAL = 19
_TIMESTAMP_S = 20
_TIMESTAMP_MS = 21
_TIMESTAMP_NS = 22
_UUID = 27
_TIMESTAMP_TZ = 31
_UHUGEINT = 32
_SQLNULL = 36

_PRIMITIVES = {
    _BOOLEAN: ctypes.c_bool,
    _TINYINT: ctypes.c_int8,
    _SMALLINT: ctypes.c_int16,
    _INTEGER: ctypes.c_int32,
    _BIGINT: ctypes.c_int64,
    _UTINYINT: ctypes.c_uint8,
    _USMALLINT: ctypes.c_uint16,
    _UINTEGER: ctypes.c_uint32,
    _UBIGINT: ctypes.c_uint64,
    _FLOAT: ctypes.c_float,
    _DOUBLE: ctypes.c_double,
}

# Storage ticks to microseconds, as (multiplier, divisor).
_TIMESTAMP_UNITS = {
    _TIMESTAMP_S: (1_000_000, 1),
    _TIMESTAMP_MS: (1_000, 1),
    _TIMESTAMP: (1, 1),
    _TIMESTAMP_TZ: (1, 1),
    _TIMESTAMP_NS: (1, 1_000),
}

_EPOCH_DATE = datetime.date(1970, 1, 1)
_EPOCH = datetime.datetime(1970, 1, 1)
_EPOCH_UTC = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)

_STRING_T_SIZE = 16
_STRING_INLINE_LIMIT = 12
_UINT64_MASK = (1 << 64) - 1
_UUID_SIGN_FLIP = 1 << 63


class _Result(ctypes.Structure):
    _fields_ = [
        ("deprecated_column_count", ctypes.c_uint64),
        ("deprecated_row_count", ctypes.c_uint64),
        ("deprecated_rows_changed", ctypes.c_uint64),
        ("deprecated_columns", ctypes.c_void_p),
        ("deprecated_error_message", ctypes.c_char_p),
        ("internal_data", ctypes.c_void_p),
    ]


class _Hugeint(ctypes.Structure):
    _fields_ = [("lower", ctypes.c_uint64), ("upper", ctypes.c_int64)]


class _Uhugeint(ctypes.Structure):
    _fields_ = [("lower", ctypes.c_uint64), ("upper", ctypes.c_uint64)]


class _Interval(ctypes.Structure):
    _fields_ = [("months", ctypes.c_int32), ("days", ctypes.c_int32), ("micros", ctypes.c_int64)]


def _bind(lib):
    p = ctypes.c_void_p
    pp = ctypes.POINTER(ctypes.c_void_p)
    idx = ctypes.c_uint64
    res = ctypes.POINTER(_Result)
    signatures = {
        "duckdb_create_config": (ctypes.c_int, [pp]),
        "duckdb_set_config": (ctypes.c_int, [p, ctypes.c_char_p, ctypes.c_char_p]),
        "duckdb_destroy_config": (None, [pp]),
        "duckdb_open_ext": (ctypes.c_int, [ctypes.c_char_p, pp, p, pp]),
        "duckdb_close": (None, [pp]),
        "duckdb_connect": (ctypes.c_int, [p, pp]),
        "duckdb_disconnect": (None, [pp]),
        "duckdb_extract_statements": (idx, [p, ctypes.c_char_p, pp]),
        "duckdb_extract_statements_error": (ctypes.c_char_p, [p]),
        "duckdb_destroy_extracted": (None, [pp]),
        "duckdb_prepare_extracted_statement": (ctypes.c_int, [p, p, idx, pp]),
        "duckdb_prepare_error": (ctypes.c_char_p, [p]),
        "duckdb_destroy_prepare": (None, [pp]),
        "duckdb_execute_prepared": (ctypes.c_int, [p, res]),
        "duckdb_destroy_result": (None, [res]),
        "duckdb_result_error": (ctypes.c_char_p, [res]),
        "duckdb_column_count": (idx, [res]),
        "duckdb_column_type": (ctypes.c_int, [res, idx]),
        "duckdb_column_logical_type": (p, [res, idx]),
        "duckdb_decimal_scale": (ctypes.c_uint8, [p]),
        "duckdb_decimal_internal_type": (ctypes.c_int, [p]),
        "duckdb_destroy_logical_type": (None, [pp]),
        "duckdb_fetch_chunk": (p, [_Result]),
        "duckdb_destroy_data_chunk": (None, [pp]),
        "duckdb_data_chunk_get_size": (idx, [p]),
        "duckdb_data_chunk_get_vector": (p, [p, idx]),
        "duckdb_vector_get_data": (p, [p]),
        "duckdb_vector_get_validity": (ctypes.POINTER(ctypes.c_uint64), [p]),
        "duckdb_free": (None, [p]),
    }
    for name, (restype, argtypes) in signatures.items():
        fn = getattr(lib, name)
        fn.restype = restype
        fn.argtypes = argtypes


def _message(raw, fallback):
    return raw.decode("utf-8", "replace") if raw else fallback


class Connection:
    """One database and one connection opened through libtrexsql."""

    def __init__(self, lib_path, db_path, config):
        self._lib = ctypes.CDLL(lib_path)
        _bind(self._lib)
        self._db = ctypes.c_void_p()
        self._conn = ctypes.c_void_p()

        cfg = ctypes.c_void_p()
        if self._lib.duckdb_create_config(ctypes.byref(cfg)) != _SUCCESS:
            raise RuntimeError("duckdb_create_config failed")
        try:
            for key, value in config.items():
                if self._lib.duckdb_set_config(cfg, key.encode(), str(value).encode()) != _SUCCESS:
                    raise RuntimeError(f"invalid config option {key}={value}")
            err = ctypes.c_void_p()
            state = self._lib.duckdb_open_ext(
                db_path.encode(), ctypes.byref(self._db), cfg, ctypes.byref(err)
            )
            if state != _SUCCESS:
                message = _message(ctypes.string_at(err.value), "") if err.value else ""
                if err.value:
                    self._lib.duckdb_free(err)
                raise RuntimeError(message or "duckdb_open_ext failed")
        finally:
            self._lib.duckdb_destroy_config(ctypes.byref(cfg))

        if self._lib.duckdb_connect(self._db, ctypes.byref(self._conn)) != _SUCCESS:
            self._lib.duckdb_close(ctypes.byref(self._db))
            raise RuntimeError("duckdb_connect failed")

    def execute(self, sql):
        """Run every statement in sql and return the last one's rows as a list of tuples."""
        lib = self._lib
        extracted = ctypes.c_void_p()
        try:
            count = lib.duckdb_extract_statements(self._conn, sql.encode(), ctypes.byref(extracted))
            if count == 0:
                raise RuntimeError(
                    _message(lib.duckdb_extract_statements_error(extracted), "no statement to execute")
                )
            rows = []
            for index in range(count):
                rows = self._execute_extracted(extracted, index)
            return rows
        finally:
            lib.duckdb_destroy_extracted(ctypes.byref(extracted))

    def close(self):
        if self._conn.value:
            self._lib.duckdb_disconnect(ctypes.byref(self._conn))
        if self._db.value:
            self._lib.duckdb_close(ctypes.byref(self._db))

    def _execute_extracted(self, extracted, index):
        lib = self._lib
        prepared = ctypes.c_void_p()
        try:
            state = lib.duckdb_prepare_extracted_statement(
                self._conn, extracted, index, ctypes.byref(prepared)
            )
            if state != _SUCCESS:
                raise RuntimeError(_message(lib.duckdb_prepare_error(prepared), "prepare failed"))
            result = _Result()
            state = lib.duckdb_execute_prepared(prepared, ctypes.byref(result))
            try:
                if state != _SUCCESS:
                    raise RuntimeError(
                        _message(lib.duckdb_result_error(ctypes.byref(result)), "query failed")
                    )
                return self._rows(result)
            finally:
                lib.duckdb_destroy_result(ctypes.byref(result))
        finally:
            lib.duckdb_destroy_prepare(ctypes.byref(prepared))

    def _rows(self, result):
        lib = self._lib
        decoders = [
            self._decoder(result, c, lib.duckdb_column_type(ctypes.byref(result), c))
            for c in range(lib.duckdb_column_count(ctypes.byref(result)))
        ]
        rows = []
        while True:
            chunk = ctypes.c_void_p(lib.duckdb_fetch_chunk(result))
            if not chunk.value:
                return rows
            try:
                size = lib.duckdb_data_chunk_get_size(chunk)
                columns = []
                for c, decoder in enumerate(decoders):
                    vector = lib.duckdb_data_chunk_get_vector(chunk, c)
                    value_at = decoder(lib.duckdb_vector_get_data(vector), size)
                    validity = lib.duckdb_vector_get_validity(vector)
                    if validity:
                        columns.append([
                            value_at(i) if validity[i >> 6] >> (i & 63) & 1 else None
                            for i in range(size)
                        ])
                    else:
                        columns.append([value_at(i) for i in range(size)])
                rows.extend(zip(*columns))
            finally:
                lib.duckdb_destroy_data_chunk(ctypes.byref(chunk))

    def _decoder(self, result, col, type_id):
        """Return decoder(data, size) -> value_at(row) for a flat vector of type_id."""
        if type_id in _PRIMITIVES:
            ctype = _PRIMITIVES[type_id]
            return lambda data, n: (ctype * n).from_address(data).__getitem__
        if type_id == _HUGEINT:
            return _struct_decoder(_Hugeint, lambda v: (v.upper << 64) | v.lower)
        if type_id == _UHUGEINT:
            return _struct_decoder(_Uhugeint, lambda v: (v.upper << 64) | v.lower)
        if type_id == _UUID:
            return _struct_decoder(
                _Hugeint,
                lambda v: uuid.UUID(int=((v.upper & _UINT64_MASK) ^ _UUID_SIGN_FLIP) << 64 | v.lower),
            )
        if type_id == _INTERVAL:
            return _struct_decoder(
                _Interval,
                lambda v: datetime.timedelta(days=v.months * 30 + v.days, microseconds=v.micros),
            )
        if type_id == _DECIMAL:
            return self._decimal_decoder(result, col)
        if type_id == _VARCHAR:
            return lambda data, n: lambda i: _string_at(data, i).decode("utf-8")
        if type_id == _BLOB:
            return lambda data, n: lambda i: _string_at(data, i)
        if type_id == _DATE:
            return _struct_decoder(
                ctypes.c_int32, lambda days: _EPOCH_DATE + datetime.timedelta(days=days)
            )
        if type_id == _TIME:
            return _struct_decoder(ctypes.c_int64, _time)
        if type_id in _TIMESTAMP_UNITS:
            multiplier, divisor = _TIMESTAMP_UNITS[type_id]
            epoch = _EPOCH_UTC if type_id == _TIMESTAMP_TZ else _EPOCH
            return _struct_decoder(
                ctypes.c_int64,
                lambda ticks: epoch + datetime.timedelta(
                    microseconds=_truncating_div(ticks * multiplier, divisor)
                ),
            )
        if type_id == _SQLNULL:
            return lambda data, n: lambda i: None
        raise RuntimeError(f"trexsql_capi cannot convert result column {col} of DUCKDB_TYPE {type_id}")

    def _decimal_decoder(self, result, col):
        lib = self._lib
        logical = ctypes.c_void_p(lib.duckdb_column_logical_type(ctypes.byref(result), col))
        try:
            scale = lib.duckdb_decimal_scale(logical)
            unscaled = self._decoder(result, col, lib.duckdb_decimal_internal_type(logical))
        finally:
            lib.duckdb_destroy_logical_type(ctypes.byref(logical))

        def decimal_decoder(data, n):
            value_at = unscaled(data, n)
            return lambda i: decimal.Decimal(f"{value_at(i)}e-{scale}")

        return decimal_decoder


def _struct_decoder(ctype, convert):
    """Decoder for fixed-width values: reads ctype elements and maps them through convert."""

    def decoder(data, n):
        values = (ctype * n).from_address(data)
        return lambda i: convert(values[i])

    return decoder


def _string_at(data, i):
    """Payload of the i-th duckdb_string_t: inlined up to 12 bytes, else behind a pointer."""
    base = data + i * _STRING_T_SIZE
    length = ctypes.c_uint32.from_address(base).value
    if length <= _STRING_INLINE_LIMIT:
        return ctypes.string_at(base + 4, length)
    return ctypes.string_at(ctypes.c_void_p.from_address(base + 8).value, length)


def _truncating_div(value, divisor):
    quotient = abs(value) // divisor
    return quotient if value >= 0 else -quotient


def _time(micros):
    seconds, micros = divmod(micros, 1_000_000)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return datetime.time(hours, minutes, seconds, micros)
