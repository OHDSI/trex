//! Parameter values received from clients and binary column values sent to them.

use std::sync::Arc;

use chrono::{DateTime, Duration, NaiveDate, NaiveTime};
use duckdb::arrow::array::{Array, ArrayRef, AsArray, BinaryArray};
use duckdb::arrow::compute::kernels::cast::cast;
use duckdb::arrow::datatypes::{
    DataType, Decimal128Type, Field, Schema, TimeUnit, TimestampMicrosecondType, TimestampMillisecondType,
    TimestampNanosecondType, TimestampSecondType,
};
use duckdb::arrow::record_batch::RecordBatch;
use pgwire::api::results::{FieldFormat, FieldInfo};
use pgwire::api::Type;

/// Microseconds between the Unix epoch and 2000-01-01, the epoch of the binary
/// timestamp format.
const EPOCH_OFFSET_MICROS: i64 = 946_684_800_000_000;

/// Text the engine casts to `ty`, from a parameter in either wire format.
pub(crate) fn parameter_text(ty: &Type, binary: bool, value: &[u8]) -> Result<String, String> {
    if !binary {
        let text = std::str::from_utf8(value).map_err(|_| "invalid UTF-8 in a text parameter".to_string())?;
        return match (text.strip_prefix("\\x"), text.split_once([' ', 'T'])) {
            (Some(hex), _) if *ty == Type::BYTEA => blob_text(&unhex(hex)?),
            // Drivers send dates with a time or an offset, which PostgreSQL ignores.
            (_, Some((date, rest))) if *ty == Type::DATE && rest.starts_with(['+', '-', '0', '1', '2']) => {
                Ok(date.to_string())
            }
            _ => Ok(text.to_string()),
        };
    }
    let bad = || format!("incorrect binary data format for a {} parameter", ty.name());
    macro_rules! number {
        ($t:ty) => {
            <$t>::from_be_bytes(value.try_into().map_err(|_| bad())?)
        };
    }
    Ok(match *ty {
        Type::BOOL => (value.first().ok_or_else(bad)? != &0).to_string(),
        Type::INT2 => number!(i16).to_string(),
        Type::INT4 => number!(i32).to_string(),
        Type::INT8 => number!(i64).to_string(),
        Type::OID => number!(u32).to_string(),
        Type::FLOAT4 => number!(f32).to_string(),
        Type::FLOAT8 => number!(f64).to_string(),
        Type::TEXT | Type::VARCHAR | Type::BPCHAR | Type::NAME | Type::UNKNOWN | Type::JSON => {
            std::str::from_utf8(value).map_err(|_| bad())?.to_string()
        }
        Type::JSONB => std::str::from_utf8(value.get(1..).ok_or_else(bad)?).map_err(|_| bad())?.to_string(),
        Type::BYTEA => blob_text(value)?,
        Type::UUID => {
            let hex = format!("{:032x}", number!(u128));
            format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
        }
        Type::DATE => match number!(i32) {
            i32::MAX => "infinity".to_string(),
            i32::MIN => "-infinity".to_string(),
            days => NaiveDate::from_ymd_opt(2000, 1, 1)
                .and_then(|d| d.checked_add_signed(Duration::days(days.into())))
                .ok_or_else(bad)?
                .format("%Y-%m-%d")
                .to_string(),
        },
        Type::TIMESTAMP | Type::TIMESTAMPTZ => match number!(i64) {
            i64::MAX => "infinity".to_string(),
            i64::MIN => "-infinity".to_string(),
            micros => {
                let at = micros
                    .checked_add(EPOCH_OFFSET_MICROS)
                    .and_then(DateTime::from_timestamp_micros)
                    .ok_or_else(bad)?;
                let zone = if *ty == Type::TIMESTAMPTZ { "+00" } else { "" };
                format!("{}{zone}", at.format("%Y-%m-%d %H:%M:%S%.6f"))
            }
        },
        Type::TIME => {
            let micros = number!(i64);
            NaiveTime::from_num_seconds_from_midnight_opt(
                u32::try_from(micros.div_euclid(1_000_000)).map_err(|_| bad())?,
                micros.rem_euclid(1_000_000) as u32 * 1_000,
            )
            .ok_or_else(bad)?
            .format("%H:%M:%S%.6f")
            .to_string()
        }
        Type::INTERVAL if value.len() == 16 => {
            let micros = i64::from_be_bytes(value[..8].try_into().map_err(|_| bad())?);
            let days = i32::from_be_bytes(value[8..12].try_into().map_err(|_| bad())?);
            let months = i32::from_be_bytes(value[12..].try_into().map_err(|_| bad())?);
            format!("{months} months {days} days {micros} microseconds")
        }
        Type::NUMERIC => numeric_text(value).ok_or_else(bad)?,
        _ => return Err(format!("binary parameters of type {} are not supported", ty.name())),
    })
}

fn unhex(hex: &str) -> Result<Vec<u8>, String> {
    let digits: Option<Vec<u8>> = hex.chars().map(|c| c.to_digit(16).map(|d| d as u8)).collect();
    match digits {
        Some(d) if d.len() % 2 == 0 => Ok(d.chunks(2).map(|p| p[0] << 4 | p[1]).collect()),
        _ => Err("invalid hexadecimal data in a bytea parameter".to_string()),
    }
}

fn blob_text(bytes: &[u8]) -> Result<String, String> {
    Ok(bytes.iter().map(|b| format!("\\x{b:02X}")).collect())
}

fn numeric_text(value: &[u8]) -> Option<String> {
    let words: Vec<i16> = value.chunks_exact(2).map(|c| i16::from_be_bytes([c[0], c[1]])).collect();
    let [count, weight, sign, scale, digits @ ..] = words.as_slice() else { return None };
    match *sign as u16 {
        0xC000 => return Some("NaN".to_string()),
        0xD000 => return Some("Infinity".to_string()),
        0xF000 => return Some("-Infinity".to_string()),
        _ => {}
    }
    if digits.len() != usize::try_from(*count).ok()? {
        return None;
    }
    let (weight, scale) = (i32::from(*weight), usize::try_from(*scale).ok()?);
    let group = |at: i32| usize::try_from(weight - at).ok().and_then(|i| digits.get(i)).copied().unwrap_or(0);
    let mut out: String = (0..=weight.max(0)).rev().map(|at| format!("{:04}", group(at))).collect();
    out = match out.trim_start_matches('0') {
        "" => "0".to_string(),
        digits => digits.to_string(),
    };
    if scale > 0 {
        let fraction: String = (1..=scale.div_ceil(4) as i32).map(|at| format!("{:04}", group(-at))).collect();
        out = format!("{out}.{}", &fraction[..scale]);
    }
    Some(if *sign == 0x4000 { format!("-{out}") } else { out })
}

/// Engine type a parameter of wire type `ty` is cast to. `value` settles the
/// precision of a numeric, as it does for a literal.
pub(crate) fn cast_type(ty: &Type, value: Option<&str>) -> String {
    match *ty {
        Type::BOOL => "BOOLEAN",
        Type::INT2 => "SMALLINT",
        Type::INT4 => "INTEGER",
        Type::INT8 | Type::OID => "BIGINT",
        Type::FLOAT4 => "FLOAT",
        Type::FLOAT8 => "DOUBLE",
        Type::DATE => "DATE",
        Type::TIME => "TIME",
        Type::TIMESTAMP => "TIMESTAMP",
        Type::TIMESTAMPTZ => "TIMESTAMPTZ",
        Type::INTERVAL => "INTERVAL",
        Type::BYTEA => "BLOB",
        Type::UUID => "UUID",
        Type::NUMERIC => return value.map_or("DECIMAL(18,3)".to_string(), numeric_cast_type),
        _ => "VARCHAR",
    }
    .to_string()
}

fn numeric_cast_type(value: &str) -> String {
    let value = value.trim().trim_start_matches(['-', '+']);
    let (mantissa, exponent) = match value.split_once(['e', 'E']) {
        Some((m, e)) => (m, e.parse::<i64>().ok()),
        None => (value, Some(0)),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if let (Some(exponent), true) = (exponent, digits(whole) && digits(fraction)) {
        let scale = (fraction.len() as i64).saturating_sub(exponent).max(0);
        let before = (whole.trim_start_matches('0').len() as i64).saturating_add(exponent).max(0);
        let width = scale.saturating_add(before).max(1);
        if width <= 38 {
            return format!("DECIMAL({width},{scale})");
        }
    }
    "DOUBLE".to_string()
}

/// Encode the columns whose text form differs from their binary one. The
/// returned header describes them as raw bytes and is only for encoding.
pub(crate) fn encode_binary_columns(
    header: &Arc<Vec<FieldInfo>>,
    batches: Vec<RecordBatch>,
) -> (Arc<Vec<FieldInfo>>, Vec<RecordBatch>) {
    let raw = |f: &FieldInfo| f.format() == FieldFormat::Binary && matches!(*f.datatype(), Type::NUMERIC | Type::TIMESTAMPTZ);
    if header.iter().all(|f| f.format() == FieldFormat::Text) {
        return (header.clone(), batches);
    }
    let batches = batches.into_iter().map(|batch| {
        let schema = batch.schema();
        let columns = header.iter().zip(schema.fields()).zip(batch.columns()).map(|((info, field), column)| {
            let column = match field.data_type() {
                DataType::Int8 if info.format() == FieldFormat::Binary => cast(column, &DataType::Int16).unwrap_or(column.clone()),
                _ if raw(info) => binary_column(column),
                _ => column.clone(),
            };
            (Field::new(field.name(), column.data_type().clone(), true), column)
        });
        let (fields, columns): (Vec<Field>, Vec<ArrayRef>) = columns.unzip();
        RecordBatch::try_new(Arc::new(Schema::new(fields)), columns).unwrap_or(batch)
    });
    let batches = batches.collect();
    let header = header.iter().map(|f| {
        let ty = if raw(f) { Type::BYTEA } else { f.datatype().clone() };
        FieldInfo::new(f.name().to_string(), None, None, ty, f.format())
    });
    (Arc::new(header.collect()), batches)
}

fn binary_column(column: &ArrayRef) -> ArrayRef {
    let values: Vec<Option<Vec<u8>>> = (0..column.len())
        .map(|i| {
            if column.is_null(i) {
                return None;
            }
            Some(match column.data_type() {
                DataType::Decimal128(_, scale) => {
                    numeric_binary(column.as_primitive::<Decimal128Type>().value(i), (*scale).max(0) as usize)
                }
                DataType::UInt64 => numeric_binary(
                    column.as_primitive::<duckdb::arrow::datatypes::UInt64Type>().value(i).into(),
                    0,
                ),
                DataType::Timestamp(unit, _) => {
                    let unix = match unit {
                        TimeUnit::Second => column.as_primitive::<TimestampSecondType>().value(i).saturating_mul(1_000_000),
                        TimeUnit::Millisecond => column.as_primitive::<TimestampMillisecondType>().value(i).saturating_mul(1_000),
                        TimeUnit::Microsecond => column.as_primitive::<TimestampMicrosecondType>().value(i),
                        TimeUnit::Nanosecond => column.as_primitive::<TimestampNanosecondType>().value(i).div_euclid(1_000),
                    };
                    // The engine keeps infinities one step inside the range.
                    let wire = match unix {
                        i64::MAX => i64::MAX,
                        n if n <= -i64::MAX => i64::MIN,
                        n => n.saturating_sub(EPOCH_OFFSET_MICROS),
                    };
                    wire.to_be_bytes().to_vec()
                }
                other => panic!("no binary encoding for {other}"),
            })
        })
        .collect();
    Arc::new(BinaryArray::from_iter(values))
}

/// Binary numeric: base-10000 digits with the weight of the first one.
fn numeric_binary(value: i128, scale: usize) -> Vec<u8> {
    let mut digits = value.unsigned_abs().to_string();
    digits = format!("{digits:0>width$}", width = scale + 1);
    let (whole, fraction) = digits.split_at(digits.len() - scale);
    let whole = format!("{whole:0>width$}", width = whole.len().div_ceil(4) * 4);
    let fraction = format!("{fraction:0<width$}", width = scale.div_ceil(4) * 4);
    let groups: Vec<i16> = (whole.clone() + &fraction)
        .as_bytes()
        .chunks(4)
        .map(|c| c.iter().fold(0, |n, d| n * 10 + i16::from(d - b'0')))
        .collect();
    let leading = groups.iter().take_while(|g| **g == 0).count();
    let groups = &groups[leading..];
    let used = groups.iter().rposition(|g| *g != 0).map_or(0, |p| p + 1);
    let weight = if used == 0 { 0 } else { whole.len() as i16 / 4 - 1 - leading as i16 };
    let sign = if value < 0 { 0x4000 } else { 0 };
    let head = [used as i16, weight, sign, scale as i16];
    head.iter().chain(&groups[..used]).flat_map(|w| w.to_be_bytes()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use duckdb::arrow::array::{Decimal128Array, Int8Array, TimestampMicrosecondArray};

    fn words(words: &[i16]) -> Vec<u8> {
        words.iter().flat_map(|w| w.to_be_bytes()).collect()
    }

    #[test]
    fn numeric_round_trips() {
        for (value, scale, wire, text) in [
            (0, 0, vec![0, 0, 0, 0], "0"),
            (150, 2, vec![2, 0, 0, 2, 1, 5000], "1.50"),
            (-12_345_678, 3, vec![3, 1, 0x4000, 3, 1, 2345, 6780], "-12345.678"),
            (5, 6, vec![1, -2, 0, 6, 500], "0.000005"),
            (100_000_000, 0, vec![1, 2, 0, 0, 1], "100000000"),
            (12, 5, vec![2, -1, 0, 5, 1, 2000], "0.00012"),
        ] {
            let binary = numeric_binary(value, scale);
            assert_eq!(binary, words(&wire), "{text}");
            assert_eq!(numeric_text(&binary).as_deref(), Some(text));
        }
        let widest = numeric_binary(-(10i128.pow(38) - 1), 10);
        assert_eq!(numeric_text(&widest).unwrap(), format!("-{}.{}", "9".repeat(28), "9".repeat(10)));
        assert_eq!(numeric_text(&words(&[0, 0, 0xC000u16 as i16, 0])).as_deref(), Some("NaN"));
        assert_eq!(numeric_text(&[0]), None);
    }

    #[test]
    fn numeric_casts_keep_every_digit() {
        for (value, ty) in [
            ("1.50", "DECIMAL(3,2)"),
            ("-0.001", "DECIMAL(3,3)"),
            ("0", "DECIMAL(1,0)"),
            ("1E+3", "DECIMAL(4,0)"),
            ("12e-4", "DECIMAL(4,4)"),
            ("NaN", "DOUBLE"),
            ("1e99999999999999999999", "DOUBLE"),
            ("1e9223372036854775807", "DOUBLE"),
        ] {
            assert_eq!(cast_type(&Type::NUMERIC, Some(value)), ty, "{value}");
        }
        assert_eq!(numeric_cast_type(&"9".repeat(39)), "DOUBLE");
    }

    #[test]
    fn binary_parameters() {
        let micros = (86_400_000_000i64 + 1_500_000).to_be_bytes();
        for (ty, bytes, text) in [
            (Type::BOOL, vec![1], "true"),
            (Type::INT2, (-3i16).to_be_bytes().to_vec(), "-3"),
            (Type::INT8, i64::MIN.to_be_bytes().to_vec(), "-9223372036854775808"),
            (Type::FLOAT8, 2.5f64.to_be_bytes().to_vec(), "2.5"),
            (Type::TEXT, "é'".as_bytes().to_vec(), "é'"),
            (Type::DATE, (-1i32).to_be_bytes().to_vec(), "1999-12-31"),
            (Type::TIMESTAMP, micros.to_vec(), "2000-01-02 00:00:01.500000"),
            (Type::TIMESTAMPTZ, micros.to_vec(), "2000-01-02 00:00:01.500000+00"),
            (Type::TIME, 3_723_000_001i64.to_be_bytes().to_vec(), "01:02:03.000001"),
            (Type::BYTEA, vec![0, 0xAB], "\\x00\\xAB"),
            (Type::UUID, 1u128.to_be_bytes().to_vec(), "00000000-0000-0000-0000-000000000001"),
        ] {
            assert_eq!(parameter_text(&ty, true, &bytes).as_deref(), Ok(text), "{ty}");
        }
        assert_eq!(parameter_text(&Type::BYTEA, false, b"\\x00ab").as_deref(), Ok("\\x00\\xAB"));
        assert_eq!(parameter_text(&Type::DATE, false, b"2020-02-03 +08").as_deref(), Ok("2020-02-03"));
        assert_eq!(parameter_text(&Type::DATE, false, b"2020-02-03T00:00:00Z").as_deref(), Ok("2020-02-03"));
        assert_eq!(parameter_text(&Type::DATE, false, b"2020-02-03").as_deref(), Ok("2020-02-03"));
        assert!(parameter_text(&Type::INT4, true, &[1]).is_err());
        assert!(parameter_text(&Type::INT4_ARRAY, true, &[0; 20]).is_err());
        assert!(parameter_text(&Type::TEXT, false, &[0xff]).is_err());
    }

    #[test]
    fn binary_result_columns() {
        let columns: Vec<ArrayRef> = vec![
            Arc::new(Decimal128Array::from(vec![Some(150), None]).with_precision_and_scale(10, 2).unwrap()),
            Arc::new(TimestampMicrosecondArray::from(vec![EPOCH_OFFSET_MICROS + 7, i64::MAX]).with_timezone("UTC")),
            Arc::new(Int8Array::from(vec![-1, 2])),
        ];
        let fields = columns.iter().map(|c| Field::new("c", c.data_type().clone(), true)).collect::<Vec<_>>();
        let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), columns).unwrap();
        let header = [Type::NUMERIC, Type::TIMESTAMPTZ, Type::INT2]
            .map(|t| FieldInfo::new("c".to_string(), None, None, t, FieldFormat::Binary));
        let (header, batches) = encode_binary_columns(&Arc::new(header.to_vec()), vec![batch]);
        let rows = crate::pgwire_server::encode_batches_safely(header, batches);
        let row = |i: usize| rows[i].as_ref().unwrap().data.to_vec();
        let mut first = [12u32.to_be_bytes().to_vec(), words(&[2, 0, 0, 2, 1, 5000])].concat();
        first.extend([&8u32.to_be_bytes()[..], &7i64.to_be_bytes(), &2u32.to_be_bytes(), &(-1i16).to_be_bytes()].concat());
        assert_eq!(row(0), first);
        assert_eq!(row(1)[..4], (-1i32).to_be_bytes());
        assert_eq!(row(1)[8..16], i64::MAX.to_be_bytes());
    }
}
