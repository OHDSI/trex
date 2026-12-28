//! Extended query protocol: Parse, Bind, Describe and Execute.

use std::future::Future;
use std::sync::OnceLock;

use futures::{FutureExt, Sink, SinkExt};
use pgwire::api::portal::Portal;
use pgwire::api::query::{send_describe_response, ExtendedQueryHandler};
use pgwire::api::results::{DescribePortalResponse, DescribeStatementResponse};
use pgwire::api::stmt::{QueryParser, StoredStatement};
use pgwire::api::store::{Entry, PortalStore};
use pgwire::api::{ClientPortalStore, DEFAULT_NAME};
use pgwire::messages::data::{NoData, ParameterDescription};
use pgwire::messages::extendedquery::{Describe, TARGET_TYPE_BYTE_STATEMENT};
use pgwire::messages::PgWireBackendMessage;

use super::*;
use crate::describe::{self, Describer};
use crate::wire_values::{cast_type, encode_binary_columns, parameter_text};

/// A parsed statement. Its parameter types are settled once, so that Bind values
/// are read the way Describe announced them.
#[derive(Debug, Default)]
pub struct ParsedStatement {
    sql: String,
    parameter_types: OnceLock<Vec<Type>>,
}

#[derive(Debug, Default)]
pub struct StatementParser;

#[async_trait]
impl QueryParser for StatementParser {
    type Statement = Arc<ParsedStatement>;

    async fn parse_sql<C>(&self, _: &C, sql: &str, _: &[Option<Type>]) -> PgWireResult<Option<Self::Statement>>
    where
        C: ClientInfo + Unpin + Send + Sync,
    {
        Ok(Some(Arc::new(ParsedStatement { sql: sql.to_owned(), parameter_types: OnceLock::new() })))
    }

    fn get_parameter_types(&self, stmt: &Self::Statement) -> PgWireResult<Vec<Type>> {
        Ok(stmt.parameter_types.get().cloned().unwrap_or_default())
    }

    fn get_result_schema(&self, _: &Self::Statement, _: Option<&Format>) -> PgWireResult<Vec<FieldInfo>> {
        Ok(vec![])
    }
}

fn user_error(sqlstate: &str, msg: impl Into<String>) -> PgWireError {
    PgWireError::UserError(Box::new(ErrorInfo::new("ERROR".to_owned(), sqlstate.to_owned(), msg.into())))
}

use super::exec_error as engine_error;

/// Turn a panic while serving a statement into an error for that statement, so
/// that the connection survives it.
pub(super) async fn guarded<T>(work: impl Future<Output = PgWireResult<T>>) -> PgWireResult<T> {
    AssertUnwindSafe(work).catch_unwind().await.unwrap_or_else(|panic| {
        Err(user_error("XX000", format!("Query processing panicked: {}", extract_panic_message(panic))))
    })
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> PgWireResult<T> + Send + 'static) -> PgWireResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|e| Err(user_error("XX000", format!("Query execution failed: {e}"))))
}

/// `sql` with each parameter cast to its type, and the values to bind. NULLs are
/// written into the statement because the session only binds text.
fn bind_values(sql: &str, types: &[Type], values: &[Option<String>]) -> (String, Vec<String>) {
    let mut bound: Vec<usize> = Vec::new();
    let sql = sql_text::replace_parameters(sql, |number| {
        let value = values[number - 1].as_deref();
        let cast = cast_type(&types[number - 1], value);
        if value.is_none() {
            return format!("CAST(NULL AS {cast})");
        }
        let at = bound.iter().position(|n| *n == number).unwrap_or_else(|| {
            bound.push(number);
            bound.len() - 1
        });
        format!("CAST(${} AS {cast})", at + 1)
    });
    (sql, bound.into_iter().map(|n| values[n - 1].clone().unwrap_or_default()).collect())
}

/// `sql` with typed NULLs for its parameters, which has the same result columns.
fn without_values(sql: &str, types: &[Type]) -> String {
    sql_text::replace_parameters(sql, |number| format!("CAST(NULL AS {})", cast_type(&types[number - 1], None)))
}

/// A write sent to HANA answers in one column named after the wrapping call,
/// connection URL included.
fn hana_column(name: String) -> String {
    if name.starts_with("trex_hana_execute(") { "result".to_owned() } else { name }
}

fn affected_rows(batches: &[RecordBatch]) -> usize {
    use duckdb::arrow::array::Int64Array;
    let count = batches.first().filter(|b| b.num_rows() > 0 && b.num_columns() == 1);
    count
        .and_then(|b| b.column(0).as_any().downcast_ref::<Int64Array>())
        .map_or(0, |a| a.value(0).max(0) as usize)
}

/// Response to a transaction control statement. Clients keep track of the open
/// transaction by it.
pub(super) fn transaction_response(sql: &str) -> Option<Response> {
    Some(match sql_text::transaction(sql)? {
        Transaction::Begin => Response::TransactionStart(Tag::new("BEGIN")),
        Transaction::Commit => Response::TransactionEnd(Tag::new("COMMIT")),
        Transaction::Rollback => Response::TransactionEnd(Tag::new("ROLLBACK")),
    })
}

fn status_response(sql: &str, batches: &[RecordBatch]) -> Response {
    if let Some(response) = transaction_response(sql) {
        return response;
    }
    let name = sql_text::command_tag(sql);
    let tag = Tag::new(&name);
    Response::Execution(match name.as_str() {
        "INSERT" => tag.with_oid(0).with_rows(affected_rows(batches)),
        _ if sql_text::counts_rows(&name) => tag.with_rows(affected_rows(batches)),
        _ => tag,
    })
}

fn row_response(sql: &str, schema: &Schema, batches: Vec<RecordBatch>, format: &Format) -> PgWireResult<Response> {
    let header = Arc::new(schema_to_field_info(schema, format)?);
    check_format_count(format, header.len())?;
    let (encoding, batches) = encode_binary_columns(&header, batches);
    let rows = encode_batches_safely(encoding, batches);
    let mut response = QueryResponse::new(header, stream::iter(rows));
    match sql_text::command_tag(sql).as_str() {
        "INSERT" => response.set_command_tag("INSERT 0"),
        name if sql_text::counts_rows(name) => response.set_command_tag(name),
        _ => {}
    }
    Ok(Response::Query(response))
}

fn check_format_count(format: &Format, columns: usize) -> PgWireResult<()> {
    match format {
        Format::Individual(codes) if codes.len() != columns => Err(user_error(
            "08P01",
            format!("bind message has {} result formats but query has {columns} columns", codes.len()),
        )),
        _ => Ok(()),
    }
}

impl TrexQueryHandler {
    /// End a failed transaction. The session has already done so when the failure
    /// came from running a statement; then this finds nothing to roll back.
    pub(super) async fn roll_back(&self) {
        let Ok(session_id) = self.session_id() else { return };
        let _ = blocking(move || {
            let _ = trex_pool_client::session_execute(session_id, "ROLLBACK");
            Ok(())
        })
        .await;
    }

    /// DEALLOCATE ALL, which the engine only offers per name.
    pub(super) async fn deallocate_all(&self) -> PgWireResult<Response> {
        let session_id = self.session_id()?;
        blocking(move || describe::deallocate_all(session_id).map_err(engine_error)).await?;
        Ok(Response::Execution(Tag::new("DEALLOCATE ALL")))
    }

    /// Point the session at the connection's database when it names one.
    async fn use_connection_database<C: ClientInfo>(&self, client: &C) -> PgWireResult<Option<HanaCredentials>> {
        let database = LoginInfo::from_client_info(client).database().map(str::to_owned);
        let credentials = ServerRegistry::instance().get_db_credentials(&self.server_host, self.server_port);
        if let (Some(db), Some(credentials)) = (&database, credentials) {
            if matches!(check_database_action(db, &credentials), DatabaseAction::SetDatabase) {
                let use_sql = format!("USE \"{}\"", db.replace('"', "\"\""));
                let session_id = self.session_id()?;
                blocking(move || {
                    trex_pool_client::session_execute(session_id, &use_sql)
                        .map(|_| ())
                        .map_err(|e| user_error("XX000", format!("Failed to set database context: {e}")))
                })
                .await?;
            }
        }
        Ok(get_hana_credentials_if_available(&database, &self.server_host, self.server_port))
    }

    /// Parameter types of `stmt` and, with `columns`, its result columns.
    async fn describe<C: ClientInfo>(
        &self,
        client: &C,
        stmt: &StoredStatement<Arc<ParsedStatement>>,
        columns: bool,
    ) -> PgWireResult<(Vec<Type>, Option<Vec<(String, Type)>>)> {
        let parsed = stmt.statement.clone();
        if is_postgres_only_set(&parsed.sql)
            || sql_text::transaction(&parsed.sql).is_some()
            || sql_text::is_deallocate_all(&parsed.sql)
        {
            return Ok((Vec::new(), None));
        }
        if describe::runs_while_binding(&parsed.sql) {
            return Err(user_error(
                "0A000",
                "this statement calls a function whose columns are only known by running it; \
                 use the simple query protocol",
            ));
        }
        let hana = self.use_connection_database(client).await?;
        let declared = stmt.parameter_types.clone();
        let session_id = self.session_id()?;
        let worker_id = self.worker_id;
        let has_temp = self.has_temp.load(Ordering::Relaxed);
        blocking(move || {
            let sql = &parsed.sql;
            let mut describer = Describer::new(worker_id, session_id, has_temp, sql).map_err(engine_error)?;
            let types = parsed.parameter_types.get_or_init(|| describer.parameter_types(sql, &declared)).clone();
            if !columns {
                return Ok((types, None));
            }
            let sql = without_values(sql, &types);
            let columns = match hana {
                Some(creds) if !is_local_session_statement(&sql) => {
                    let wrapped = wrap_query_for_hana(&sql, &creds, session_id);
                    // The scan stands in one text column when HANA rejects the query.
                    let rejected = |c: &Option<Vec<(String, Type)>>| {
                        c.as_ref().is_some_and(|c| c.len() == 1 && c[0].0 == "result" && c[0].1 == Type::TEXT)
                    };
                    let describer = std::cell::RefCell::new(describer);
                    execute_with_fallback(&wrapped, Some(&sql), |q| match describer.borrow_mut().columns(q) {
                        Ok(c) if q == wrapped && rejected(&c) => Err("HANA did not describe the query".to_string()),
                        other => other,
                    })
                    .or_else(|_| describer.borrow_mut().columns(&wrapped))
                    .map(|columns| columns.map(|c| c.into_iter().map(|(name, ty)| (hana_column(name), ty)).collect()))
                }
                _ => describer.columns(&sql),
            };
            Ok((types, columns.map_err(engine_error)?))
        })
        .await
    }

    async fn execute_portal<C>(&self, client: &C, portal: &Portal<Arc<ParsedStatement>>) -> PgWireResult<Response>
    where
        C: ClientInfo + Unpin + Send + Sync,
    {
        let query = portal.statement.statement.sql.clone();
        log_debug(&format!("ExtendedQuery: {}", query));

        // See SimpleQueryHandler::do_query for context.
        if is_postgres_only_set(&query) {
            log_debug(&format!("Intercepting pg-compat SET: {}", query));
            return Ok(Response::Execution(Tag::new("SET")));
        }

        if client.transaction_status() == TransactionStatus::Error {
            return match sql_text::transaction(&query) {
                Some(Transaction::Commit | Transaction::Rollback) => {
                    self.roll_back().await;
                    Ok(Response::TransactionEnd(Tag::new("ROLLBACK")))
                }
                _ => Err(user_error(
                    "25P02",
                    "current transaction is aborted, commands ignored until end of transaction block",
                )),
            };
        }

        if sql_text::is_deallocate_all(&query) {
            return self.deallocate_all().await;
        }

        let required = sql_text::parameters(&query).last().copied().unwrap_or(0);
        if portal.parameters.len() < required {
            return Err(user_error(
                "08P01",
                format!(
                    "bind message supplies {} parameters, but the statement requires {required}",
                    portal.parameters.len()
                ),
            ));
        }
        let (bound_query, values) = if required == 0 {
            (query.clone(), Vec::new())
        } else {
            let (types, _) = match portal.statement.statement.parameter_types.get() {
                Some(types) => (types.clone(), None),
                None => self.describe(client, &portal.statement, false).await?,
            };
            let values = portal.parameters.iter().take(types.len()).enumerate().map(|(i, value)| {
                let binary = format_for(&portal.parameter_format, i) == FieldFormat::Binary;
                value.as_ref().map(|v| parameter_text(&types[i], binary, v)).transpose()
            });
            let values: Vec<Option<String>> = values.collect::<Result<_, _>>().map_err(|e| user_error("22P03", e))?;
            bind_values(&query, &types, &values)
        };

        self.note_temp_objects(&query);
        // HANA passthrough (see SimpleQueryHandler::do_query): wrap for HANA when the
        // connection database resolves to a HANA credential, else run as-is on DuckDB.
        let (actual_query, fallback_query) = match self.use_connection_database(client).await? {
            Some(creds) if !is_local_session_statement(&query) => {
                if !values.is_empty() {
                    return Err(user_error("0A000", "query parameters are not supported on HANA connections"));
                }
                (wrap_query_for_hana(&bound_query, &creds, self.session_id()?), Some(bound_query))
            }
            _ => (bound_query, None),
        };
        let session_id = self.session_id()?;
        let (schema, batches) = blocking(move || {
            let run = |sql: &str| {
                if values.is_empty() {
                    trex_pool_client::session_execute(session_id, sql)
                } else {
                    trex_pool_client::session_execute_params(session_id, sql, &values)
                }
            };
            execute_with_fallback(&actual_query, fallback_query.as_deref(), run)
            .map_err(engine_error)
        })
        .await?;

        let status = schema.fields().is_empty()
            || (is_duckdb_non_query_schema(&schema) && !sql_text::returns_rows(&query));
        if status {
            Ok(status_response(&query, &batches))
        } else {
            row_response(&query, &schema, batches, &portal.result_column_format)
        }
    }
}

#[async_trait]
impl ExtendedQueryHandler for TrexQueryHandler {
    type Statement = Arc<ParsedStatement>;
    type QueryParser = StatementParser;

    fn query_parser(&self) -> Arc<Self::QueryParser> {
        Arc::new(StatementParser)
    }

    async fn do_query<C>(
        &self,
        client: &mut C,
        portal: &Portal<Self::Statement>,
        _max_rows: usize,
    ) -> PgWireResult<Response>
    where
        C: ClientInfo + Unpin + Send + Sync,
    {
        guarded(self.execute_portal(&*client, portal)).await
    }

    async fn on_describe<C>(&self, client: &mut C, message: Describe) -> PgWireResult<()>
    where
        C: ClientInfo + ClientPortalStore + Sink<PgWireBackendMessage> + Unpin + Send + Sync,
        C::PortalStore: PortalStore<Statement = Self::Statement>,
        C::Error: std::fmt::Debug,
        PgWireError: From<<C as Sink<PgWireBackendMessage>>::Error>,
    {
        if message.target_type == TARGET_TYPE_BYTE_STATEMENT {
            let name = message.name.as_deref().unwrap_or(DEFAULT_NAME);
            if let Some(Entry::Value(stmt)) = client.portal_store().get_statement(name) {
                let description = self.do_describe_statement(client, &stmt).await?;
                if !description.fields.is_empty() {
                    return send_describe_response(client, &description).await;
                }
                // The library announces an empty row here instead of no rows.
                let types = description.parameters.iter().map(Type::oid).collect();
                client.send(PgWireBackendMessage::ParameterDescription(ParameterDescription::new(types))).await?;
                client.send(PgWireBackendMessage::NoData(NoData::new())).await?;
                return Ok(());
            }
        }
        self._on_describe(client, message).await
    }

    async fn do_describe_statement<C>(
        &self,
        client: &mut C,
        stmt: &StoredStatement<Self::Statement>,
    ) -> PgWireResult<DescribeStatementResponse>
    where
        C: ClientInfo + Unpin + Send + Sync,
    {
        guarded(async {
            let (types, columns) = self.describe(&*client, stmt, true).await?;
            // Bind chooses the formats, so they are not known yet.
            Ok(DescribeStatementResponse::new(types, describe_fields(columns, &Format::UnifiedText)))
        })
        .await
    }

    async fn do_describe_portal<C>(
        &self,
        client: &mut C,
        portal: &Portal<Self::Statement>,
    ) -> PgWireResult<DescribePortalResponse>
    where
        C: ClientInfo + Unpin + Send + Sync,
    {
        guarded(async {
            let (_, columns) = self.describe(&*client, &portal.statement, true).await?;
            if let Some(columns) = &columns {
                check_format_count(&portal.result_column_format, columns.len())?;
            }
            Ok(DescribePortalResponse::new(describe_fields(columns, &portal.result_column_format)))
        })
        .await
    }
}

/// Row description of `columns`; no fields stand for "no data".
fn describe_fields(columns: Option<Vec<(String, Type)>>, format: &Format) -> Vec<FieldInfo> {
    let columns = columns.unwrap_or_default().into_iter().enumerate();
    columns.map(|(i, (name, ty))| FieldInfo::new(name, None, None, ty, format_for(format, i))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_are_bound_with_their_types() {
        let types = [Type::INT4, Type::TEXT, Type::NUMERIC, Type::DATE];
        let values = [Some("5".to_string()), None, Some("1.50".to_string()), Some("2020-01-02".to_string())];
        let (sql, bound) = bind_values("select $3, $1, $2, '$1', $1", &types, &values);
        assert_eq!(
            sql,
            "select CAST($1 AS DECIMAL(3,2)), CAST($2 AS INTEGER), CAST(NULL AS VARCHAR), '$1', CAST($2 AS INTEGER)"
        );
        assert_eq!(bound, ["1.50", "5"]);
        assert_eq!(without_values("select $4", &types), "select CAST(NULL AS DATE)");
    }

    #[test]
    fn result_formats_must_match_the_columns() {
        assert!(check_format_count(&Format::UnifiedBinary, 3).is_ok());
        assert!(check_format_count(&Format::Individual(vec![0, 1]), 2).is_ok());
        assert!(check_format_count(&Format::Individual(vec![0, 1]), 3).is_err());
        let fields = describe_fields(Some(vec![("a".into(), Type::INT4); 3]), &Format::Individual(vec![1, 0]));
        assert_eq!(fields[0].format(), FieldFormat::Binary);
        assert_eq!(fields[2].format(), FieldFormat::Text);
    }

    #[test]
    fn hana_writes_have_a_plain_column_name() {
        assert_eq!(hana_column("trex_hana_execute('hdbsql://h', 'x')".into()), "result");
        assert_eq!(hana_column("ID".into()), "ID");
    }

    #[tokio::test]
    async fn a_panic_becomes_an_error() {
        let result: PgWireResult<()> = guarded(async { panic!("boom") }).await;
        assert!(result.unwrap_err().to_string().contains("boom"));
    }
}
