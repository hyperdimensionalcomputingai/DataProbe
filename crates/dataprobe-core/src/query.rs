//! Queries execute in a disposable process so cancel/timeout releases engine memory.
use crate::{model::*, values};
use anyhow::{bail, ensure, Context, Result};
use arrow::datatypes::DataType;
use futures::TryStreamExt;
use lance_csr::{
    ast::{GraphPattern, ReadingClause, ValueExpression},
    engine::{EngineOptions, PersistCsr},
    parser::parse_cypher_query,
    CypherEngine, EngineSource, GraphConfig, GraphSnapshot, PinnedTable, SqlEngine,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::Arc,
    time::Instant,
};

pub const RESULT_BYTES: usize = 10 * 1024 * 1024;

/// The JSON body of a failed request. `error` is the text to show; an engine error adds its
/// `kind`, the full message as `detail` and, for a syntax error, the `line` and `column`.
pub fn error_body(error: &anyhow::Error) -> Value {
    use lance_csr::GraphError as E;
    let raw = format!("{error:#}");
    let Some(engine) = error.chain().find_map(|e| e.downcast_ref::<E>()) else {
        return serde_json::json!({ "error": raw });
    };
    let (kind, text) = match engine {
        E::ParseError {
            message,
            line,
            column,
            ..
        } => {
            // The editor marks the position, so the banner needs no raw detail.
            return serde_json::json!({
                "error": format!("Syntax error at line {line}, column {column}: {message}"),
                "kind": "syntax",
                "line": line,
                "column": column,
            });
        }
        E::UnsupportedClause { clause, .. } => (
            "unsupported",
            if clause == "CALL" {
                "CALL isn't supported: DataProbe doesn't run subqueries or procedures.".into()
            } else {
                format!("{clause} isn't supported: DataProbe runs read-only queries.")
            },
        ),
        E::UnsupportedFeature { .. } => ("unsupported", engine.to_string()),
        E::PlanError { message, .. } => {
            if let Some((line, column)) = sql_syntax_position(message) {
                return serde_json::json!({
                    "error": message,
                    "kind": "syntax",
                    "line": line,
                    "column": column,
                });
            }
            ("planning", message.clone())
        }
        E::InvalidPattern { message, .. } | E::ConfigError { message, .. } => {
            ("planning", message.clone())
        }
        E::ExecutionError { message, .. } => ("execution", message.clone()),
        other => ("execution", other.to_string()),
    };
    let mut body = serde_json::json!({ "error": text, "kind": kind });
    if raw != text {
        body["detail"] = raw.into();
    }
    body
}

/// Extract 1-based `(line, column)` from DataFusion/sqlparser error messages when present.
fn sql_syntax_position(message: &str) -> Option<(usize, usize)> {
    let (_, after_line) = message.split_once("Line: ")?;
    let (line_str, after_comma) = after_line.split_once(", Column: ")?;
    let col_str: String = after_comma
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    let line = line_str.trim().parse::<usize>().ok()?;
    let column = col_str.parse::<usize>().ok()?;
    (line >= 1 && column >= 1).then_some((line, column))
}

/// Convert typed wire values inside Rust so exact 64-bit integers never pass through JavaScript numbers.
pub fn typed_parameters(
    values: &BTreeMap<String, QueryParameter>,
) -> Result<HashMap<String, Value>> {
    ensure!(
        values.len() <= 64,
        "At most 64 query parameters are supported"
    );
    let mut names = HashSet::new();
    values
        .iter()
        .map(|(name, parameter)| {
            ensure!(
                names.insert(name.to_lowercase()),
                "Parameter names cannot differ only by case"
            );
            ensure!(
                !name.is_empty()
                    && name.len() <= 80
                    && name.chars().enumerate().all(|(i, c)| c == '_'
                        || c.is_ascii_alphabetic()
                        || (i > 0 && c.is_ascii_digit())),
                "Invalid query parameter name"
            );
            ensure!(
                parameter.value.len() <= 16_384,
                "Query parameter value exceeds 16 KiB"
            );
            let value = match parameter.kind.as_str() {
                "integer" => Value::from(
                    parameter
                        .value
                        .parse::<i64>()
                        .context("Invalid signed 64-bit integer parameter")?,
                ),
                "number" => Value::from(
                    parameter
                        .value
                        .parse::<f64>()
                        .ok()
                        .filter(|n| n.is_finite())
                        .context("Invalid numeric parameter")?,
                ),
                "string" => Value::from(parameter.value.clone()),
                "json" => json_parameter(&parameter.value)?,
                "boolean" if parameter.value == "true" => Value::Bool(true),
                "boolean" if parameter.value == "false" => Value::Bool(false),
                "null" if parameter.value.is_empty() => Value::Null,
                _ => bail!("Invalid query parameter type or value"),
            };
            Ok((name.to_lowercase(), value))
        })
        .collect()
}

/// Parse container values in Rust so integer identifiers never round through JavaScript.
pub fn json_parameter(text: &str) -> Result<Value> {
    let value: Value = serde_json::from_str(text).context("Enter a JSON list or object")?;
    ensure!(
        value.is_array() || value.is_object(),
        "JSON parameters must be a list or object"
    );
    fn check(value: &Value, depth: usize, remaining: &mut usize) -> Result<()> {
        ensure!(
            depth <= 32 && *remaining > 0,
            "JSON parameter exceeds 32 levels or 1024 values"
        );
        *remaining -= 1;
        match value {
            Value::Number(n) => ensure!(
                n.as_i64().is_some() || (n.is_f64() && n.as_f64().is_some_and(f64::is_finite)),
                "JSON integers must fit signed 64 bits; numbers must be finite"
            ),
            Value::Array(items) => {
                for item in items {
                    check(item, depth + 1, remaining)?;
                }
            }
            Value::Object(items) => {
                for item in items.values() {
                    check(item, depth + 1, remaining)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    check(&value, 0, &mut 1024)?;
    Ok(value)
}

/// Run one Cypher query on a fresh engine over the input's pinned source.
pub async fn execute(input: QueryInput) -> Result<QueryResult> {
    let engine = engine(&input.source).await?;
    run(input, &engine).await
}

/// Run one SQL query on a fresh engine over the input's pinned source.
pub async fn execute_sql(input: QueryInput) -> Result<QueryResult> {
    let engine = Arc::new(engine(&input.source).await?);
    run_sql(input, &engine).await
}

struct CollectedRows {
    max_rows: usize,
    rows: Vec<BTreeMap<String, Value>>,
    truncated: bool,
    bytes: usize,
    node_ids: HashSet<String>,
    edge_ids: HashSet<String>,
    found: HashMap<String, Entity>,
}

impl CollectedRows {
    fn new(max_rows: usize) -> Self {
        Self {
            max_rows,
            rows: vec![],
            truncated: false,
            bytes: 0,
            node_ids: HashSet::new(),
            edge_ids: HashSet::new(),
            found: HashMap::new(),
        }
    }

    fn push_batch(
        &mut self,
        batch: &arrow::record_batch::RecordBatch,
        schema: &arrow::datatypes::Schema,
        source: &Source,
    ) -> Result<bool> {
        // Converted a slice at a time: one scan batch can hold thousands of rows, and turning
        // them all into JSON before the budget check is what made a large SELECT slow.
        let slices = (0..batch.num_rows()).step_by(64);
        let rows = slices
            .flat_map(|start| values::rows(&batch.slice(start, 64.min(batch.num_rows() - start))));
        for row in rows {
            let mut public = row.clone();
            for field in schema.fields() {
                if let Some(value) = public.get_mut(field.name()) {
                    *value = public_value(field.data_type(), value);
                }
            }
            // Budget the row as it is sent, without the engine's internal fields.
            let size = serde_json::to_vec(&public)?.len();
            if self.rows.len() >= self.max_rows || self.bytes + size > RESULT_BYTES / 2 {
                self.truncated = true;
                return Ok(true);
            }
            for f in schema.fields() {
                collect_entities(
                    f.data_type(),
                    row.get(f.name()).unwrap_or(&Value::Null),
                    source,
                    &mut self.node_ids,
                    &mut self.edge_ids,
                    &mut self.found,
                );
            }
            self.bytes += size;
            self.rows.push(public);
        }
        Ok(false)
    }
}

async fn finish_result(
    input: QueryInput,
    engine: &CypherEngine,
    schema: &arrow::datatypes::Schema,
    started: Instant,
    mut collected: CollectedRows,
) -> Result<QueryResult> {
    let mut graph = Graph::default();
    lookup(
        engine,
        &input.source,
        &collected.edge_ids,
        false,
        &mut collected.found,
    )
    .await?;
    for e in collected.edge_ids.iter().collect::<BTreeSet<_>>() {
        if let Some(e) = collected.found.get(e) {
            if graph.edges.len() >= input.node_limit * 2 {
                graph.truncated = true;
                break;
            }
            collected.node_ids.insert(e.source.clone().unwrap());
            collected.node_ids.insert(e.target.clone().unwrap());
            graph.edges.push(e.clone());
        }
    }
    lookup(
        engine,
        &input.source,
        &collected.node_ids,
        true,
        &mut collected.found,
    )
    .await?;
    for n in collected.node_ids.iter().collect::<BTreeSet<_>>() {
        if let Some(n) = collected.found.get(n) {
            if graph.nodes.len() >= input.node_limit {
                graph.truncated = true;
                break;
            }
            graph.nodes.push(n.clone());
        }
    }
    let visible: HashSet<_> = graph.nodes.iter().map(|n| n.id.clone()).collect();
    let edge_count = graph.edges.len();
    graph.edges.retain(|e| {
        visible.contains(e.source.as_ref().unwrap()) && visible.contains(e.target.as_ref().unwrap())
    });
    graph.truncated |= edge_count != graph.edges.len();
    let total_rows = collected.rows.len();
    let result = QueryResult {
        request_id: input.request_id,
        fields: schema
            .fields()
            .iter()
            .map(|f| {
                let mut field = values::field(f);
                if let Some(kind) = graph_value_kind(f.data_type()) {
                    field.data_type = kind.into();
                    field.children.clear();
                }
                field
            })
            .collect(),
        rows: collected.rows,
        graph,
        truncated: collected.truncated,
        elapsed_ms: started.elapsed().as_millis(),
        total_rows,
    };
    ensure!(
        serde_json::to_vec(&result)?.len() <= RESULT_BYTES,
        "Result properties exceed the 10 MiB response budget; return fewer columns or rows"
    );
    Ok(result)
}

/// Run a read-only SQL query (including `GRAPH_TABLE` clauses) against the shared engine snapshot.
pub async fn run_sql(input: QueryInput, engine: &Arc<CypherEngine>) -> Result<QueryResult> {
    ensure!(
        (1..=5000).contains(&input.node_limit),
        "Graph node limit must be between 1 and 5000"
    );
    ensure!(input.query.len() <= 16_384, "Query text exceeds 16 KiB");
    let started = Instant::now();
    let params = typed_parameters(&input.parameters)?;
    // Streamed like `run`: reading stops once the row or byte budget is spent, and dropping
    // the stream (Cancel) stops the remaining work.
    let mut stream = SqlEngine::from_engine(engine.clone())
        .execute_stream(&input.query, params)
        .await?;
    let schema = stream.schema();
    // SQL rows stop at the node limit, as they did when it was appended as a LIMIT.
    let mut collected = CollectedRows::new(input.node_limit);
    while let Some(batch) = stream.try_next().await? {
        if collected.push_batch(&batch, schema.as_ref(), &input.source)? {
            break;
        }
    }
    finish_result(input, engine, schema.as_ref(), started, collected).await
}

/// Parse the complete statement before executing the engine's read-only language.
///
/// Dropping the returned future drops the engine stream, which cancels the remaining work.
pub async fn run(input: QueryInput, engine: &CypherEngine) -> Result<QueryResult> {
    ensure!(
        (1..=5000).contains(&input.node_limit),
        "Graph node limit must be between 1 and 5000"
    );
    ensure!(input.query.len() <= 16_384, "Query text exceeds 16 KiB");
    let ast = parse_cypher_query(&input.query)?;
    validate_query_shape(&ast)?;
    let started = Instant::now();
    let mapping = input
        .source
        .mapping
        .as_ref()
        .context("Graph mapping missing")?;
    let mut stream = engine
        .execute_stream(&input.query, typed_parameters(&input.parameters)?)
        .await?;
    let schema = stream.schema();
    let mut collected = CollectedRows::new(5000);
    while let Some(batch) = stream.try_next().await? {
        if collected.push_batch(&batch, schema.as_ref(), &input.source)? {
            break;
        }
    }
    // Provenance comes from parsed bindings, including WITH aliases, not column-name guesses.
    if ast.union_branches.is_empty() {
        let mut bindings = HashMap::new();
        bind_reading(&ast.reading_clauses, mapping, &mut bindings);
        if let Some(with) = &ast.with_clause {
            project_with(with, &mut bindings);
        }
        bind_reading(&ast.post_with_reading_clauses, mapping, &mut bindings);
        for stage in &ast.further_with_stages {
            project_with(&stage.with_clause, &mut bindings);
            bind_reading(&stage.reading_clauses, mapping, &mut bindings);
        }
        for item in &ast.return_clause.items {
            if let ValueExpression::Variable(variable) = &item.expression {
                if let Some(binding) = bindings.get(&variable.to_lowercase()) {
                    let name = item.alias.as_ref().unwrap_or(variable).to_lowercase();
                    let separator = if binding.node { "." } else { "__" };
                    let Some(key_column) = &binding.key else {
                        let e = mapping
                            .edges
                            .iter()
                            .find(|e| e.label == binding.label)
                            .unwrap();
                        for row in &collected.rows {
                            let props = unprefixed(row.clone(), &format!("{name}__"));
                            if let Some(value) = edge_entity(&input.source, e, &props) {
                                collected.edge_ids.insert(value.id);
                            }
                        }
                        continue;
                    };
                    let column = format!("{name}{separator}{}", key_column.to_lowercase());
                    for row in &collected.rows {
                        if let Some(key) = row.get(&column).filter(|key| !key.is_null()) {
                            let id = entity_id(&input.source.source_id, &binding.label, key);
                            if binding.node {
                                collected.node_ids.insert(id);
                            } else {
                                collected.edge_ids.insert(id);
                            }
                        }
                    }
                }
            }
        }
    }
    finish_result(input, engine, schema.as_ref(), started, collected).await
}

fn graph_value_kind(kind: &DataType) -> Option<&str> {
    if let DataType::Struct(fields) = kind {
        if let Some(kind) = fields
            .first()
            .and_then(|f| f.metadata().get("lance_csr.entity"))
        {
            return Some(if kind == "node" {
                "Node"
            } else {
                "Relationship"
            });
        }
        if fields.iter().any(|f|f.name()=="node_records"&&matches!(f.data_type(),DataType::List(inner) if graph_value_kind(inner.data_type())==Some("Node"))){return Some("Path");}
    }
    None
}

/// Engine metadata stays behind the provider boundary; result records expose graph concepts.
fn public_value(kind: &DataType, value: &Value) -> Value {
    if value.is_null() {
        return Value::Null;
    }
    match kind {
        DataType::Struct(fields) => match graph_value_kind(kind) {
            Some("Node" | "Relationship") => {
                let mut properties = value["__lance_csr_properties"].clone();
                if let Some(DataType::Struct(columns)) = fields
                    .iter()
                    .find(|f| f.name() == "__lance_csr_properties")
                    .map(|f| f.data_type())
                {
                    for column in columns {
                        if let Some(n) = crate::embedding::dimension(column.data_type()) {
                            omit_vector(&mut properties[column.name()], n);
                        }
                    }
                }
                let mut result = serde_json::json!({"type":value["__lance_csr_identity"]["label"],"properties":properties});
                if graph_value_kind(kind) == Some("Relationship") {
                    for (public, internal) in [
                        ("source", "__lance_csr_start"),
                        ("target", "__lance_csr_end"),
                    ] {
                        if let Some(field) = fields.iter().find(|f| f.name() == internal) {
                            result[public] = public_value(field.data_type(), &value[internal]);
                        }
                    }
                }
                result
            }
            Some("Path") => {
                let mut result = serde_json::json!({"length":value["length"]});
                for (public, internal) in [
                    ("nodes", "node_records"),
                    ("relationships", "relationships"),
                ] {
                    if let Some(field) = fields.iter().find(|f| f.name() == internal) {
                        result[public] = public_value(field.data_type(), &value[internal]);
                    }
                }
                result
            }
            _ => fields
                .iter()
                .map(|f| {
                    (
                        f.name().clone(),
                        public_value(f.data_type(), &value[f.name()]),
                    )
                })
                .collect(),
        },
        DataType::List(inner) | DataType::LargeList(inner) | DataType::FixedSizeList(inner, _) => {
            Value::Array(
                value
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|v| public_value(inner.data_type(), v))
                    .collect(),
            )
        }
        _ => value.clone(),
    }
}

fn validate_query_shape(query: &lance_csr::ast::CypherQuery) -> Result<()> {
    let clauses: Vec<_> = query
        .reading_clauses
        .iter()
        .chain(&query.post_with_reading_clauses)
        .chain(
            query
                .further_with_stages
                .iter()
                .flat_map(|s| &s.reading_clauses),
        )
        .collect();
    // shortcut: multiple UNWIND clauses can panic in the pinned engine; enable after its upstream regression is fixed.
    ensure!(clauses.iter().filter(|c|matches!(c,ReadingClause::Unwind(_))).count()<=1,"Multiple UNWIND clauses are unavailable in this engine revision. Use one UNWIND or separate queries.");
    for branch in &query.union_branches {
        validate_query_shape(&branch.query)?;
    }
    Ok(())
}

#[derive(Clone)]
struct Binding {
    label: String,
    key: Option<String>,
    node: bool,
}

fn bind_node(
    node: &lance_csr::ast::NodePattern,
    inferred: Option<&str>,
    mapping: &Mapping,
    bindings: &mut HashMap<String, Binding>,
) {
    let label = node.labels.first().map(String::as_str).or(inferred);
    if node.labels.len() > 1 {
        return;
    }
    if let (Some(variable), Some(label)) = (&node.variable, label) {
        if let Some(n) = mapping
            .nodes
            .iter()
            .find(|n| n.label.eq_ignore_ascii_case(label))
        {
            bindings.insert(
                variable.to_lowercase(),
                Binding {
                    label: n.label.clone(),
                    key: Some(n.key.clone()),
                    node: true,
                },
            );
        }
    }
}

fn bind_reading(
    clauses: &[ReadingClause],
    mapping: &Mapping,
    bindings: &mut HashMap<String, Binding>,
) {
    use lance_csr::ast::RelationshipDirection;
    for clause in clauses {
        if let ReadingClause::Match(matched) = clause {
            for pattern in &matched.patterns {
                match pattern {
                    GraphPattern::Node(node) => bind_node(node, None, mapping, bindings),
                    GraphPattern::Path(path) => {
                        bind_node(&path.start_node, None, mapping, bindings);
                        for (index, segment) in path.segments.iter().enumerate() {
                            let relationship = &segment.relationship;
                            let edge = relationship
                                .types
                                .first()
                                .filter(|_| relationship.types.len() == 1)
                                .and_then(|label| {
                                    mapping
                                        .edges
                                        .iter()
                                        .find(|e| e.label.eq_ignore_ascii_case(label))
                                });
                            let endpoints = edge.and_then(|e| match relationship.direction {
                                RelationshipDirection::Outgoing => {
                                    Some((e.source_type.as_str(), e.target_type.as_str()))
                                }
                                RelationshipDirection::Incoming => {
                                    Some((e.target_type.as_str(), e.source_type.as_str()))
                                }
                                RelationshipDirection::Undirected
                                    if e.source_type == e.target_type =>
                                {
                                    Some((e.source_type.as_str(), e.target_type.as_str()))
                                }
                                _ => None,
                            });
                            if index == 0 {
                                bind_node(
                                    &path.start_node,
                                    endpoints.map(|e| e.0),
                                    mapping,
                                    bindings,
                                );
                            }
                            bind_node(&segment.end_node, endpoints.map(|e| e.1), mapping, bindings);
                            if relationship.length.is_none() {
                                if let (Some(variable), Some(edge)) = (&relationship.variable, edge)
                                {
                                    bindings.insert(
                                        variable.to_lowercase(),
                                        Binding {
                                            label: edge.label.clone(),
                                            key: edge.key.clone(),
                                            node: false,
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

fn project_with(clause: &lance_csr::ast::WithClause, bindings: &mut HashMap<String, Binding>) {
    *bindings = clause
        .items
        .iter()
        .filter_map(|item| {
            if let ValueExpression::Variable(name) = &item.expression {
                bindings
                    .get(&name.to_lowercase())
                    .cloned()
                    .map(|binding| (item.alias.as_ref().unwrap_or(name).to_lowercase(), binding))
            } else {
                None
            }
        })
        .collect();
}

fn mapped_table<'a>(source: &'a Source, name: &str) -> Result<&'a Table> {
    mapped_table_in(&source.tables, name)
}

fn mapped_table_in<'a>(tables: &'a [Table], name: &str) -> Result<&'a Table> {
    tables
        .iter()
        .find(|t| t.name == name)
        .with_context(|| format!("Mapped table {name} is not open"))
}

/// Hand lance-csr the exact version this session opened.
async fn pinned(table: &Table) -> Result<EngineSource> {
    Ok(EngineSource::open_lance(&table.path, Some(table.version), HashMap::new()).await?)
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum FindingKind {
    NullKey,
    DuplicateKey,
    NullEndpoint,
    MissingEndpoint,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFinding {
    pub kind: FindingKind,
    pub table: String,
    pub column: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_type: Option<String>,
    pub message: String,
    #[serde(default)]
    pub examples: Vec<Value>,
}

/// Complete checks over pinned key and endpoint columns.
pub async fn data_findings(mapping: &Mapping, tables: &[Table]) -> Result<Vec<String>> {
    Ok(data_findings_skipping(mapping, tables, &HashSet::new())
        .await?
        .into_iter()
        .map(|f| f.message)
        .collect())
}

pub async fn data_findings_skipping(
    mapping: &Mapping,
    tables: &[Table],
    skip: &HashSet<String>,
) -> Result<Vec<DataFinding>> {
    let ident = |name: &str| format!("\"{}\"", name.replace('"', "\"\""));
    // Tables register under t0, t1, … so names like `Order` never meet SQL keywords.
    let mut alias = HashMap::new();
    let mut sources = HashMap::new();
    for name in
        (mapping.nodes.iter().map(|n| &n.table)).chain(mapping.edges.iter().map(|e| &e.table))
    {
        let table = mapped_table_in(tables, name)?;
        let id = format!("t{}", alias.len());
        sources.insert(id.clone(), pinned(table).await?);
        alias.insert(name.as_str(), id);
    }
    let sql =
        SqlEngine::with_graph(GraphConfig::default(), sources, EngineOptions::default()).await?;
    let count = |query: String| {
        let sql = &sql;
        async move {
            let batch = sql.execute(&query, HashMap::new()).await?;
            (0..batch.num_columns())
                .map(|i| {
                    let column = arrow::compute::cast(batch.column(i), &DataType::Int64)?;
                    Ok(column
                        .as_any()
                        .downcast_ref::<arrow::array::Int64Array>()
                        .context("Count is not an integer")?
                        .value(0))
                })
                .collect::<Result<Vec<i64>>>()
        }
    };
    let mut findings = vec![];
    let finding = |kind, table: &str, column: &str, node_type: Option<&str>, message| DataFinding {
        kind,
        table: table.into(),
        column: column.into(),
        node_type: node_type.map(str::to_owned),
        message,
        examples: vec![],
    };
    let keys = (mapping.nodes.iter().map(|n| (&n.table, &n.key))).chain(
        mapping
            .edges
            .iter()
            .filter_map(|e| e.key.as_ref().map(|k| (&e.table, k))),
    );
    for (table, key) in keys {
        if skip.contains(&format!("key:{table}:{key}")) {
            continue;
        }
        let (t, k) = (&alias[table.as_str()], ident(key));
        let c = count(format!(
            "SELECT COUNT(*), COUNT({k}), COUNT(DISTINCT {k}) FROM {t}"
        ))
        .await?;
        let (total, present, distinct) = (c[0], c[1], c[2]);
        if total > present {
            findings.push(finding(
                FindingKind::NullKey,
                table,
                key,
                None,
                format!(
                    "`{table}.{key}`: {} of {total} keys are null",
                    total - present
                ),
            ));
        }
        if present > distinct {
            findings.push(finding(
                FindingKind::DuplicateKey,
                table,
                key,
                None,
                format!(
                    "`{table}.{key}`: {} of {total} rows repeat another row's key",
                    present - distinct
                ),
            ));
        }
    }
    for e in &mapping.edges {
        for (column, label) in [(&e.source, &e.source_type), (&e.target, &e.target_type)] {
            if skip.contains(&format!("end:{}:{column}:{label}", e.table)) {
                continue;
            }
            let node = (mapping.nodes.iter())
                .find(|n| n.label.eq_ignore_ascii_case(label))
                .context("Relationship endpoint type is not mapped")?;
            let (t, n, c, k) = (
                &alias[e.table.as_str()],
                &alias[node.table.as_str()],
                ident(column),
                ident(&node.key),
            );
            let totals = count(format!("SELECT COUNT(*), COUNT({c}) FROM {t}")).await?;
            let missing = count(format!(
                "SELECT COUNT(*) FROM {t} e WHERE e.{c} IS NOT NULL \
                 AND NOT EXISTS (SELECT 1 FROM {n} n WHERE n.{k} = e.{c})"
            ))
            .await?[0];
            let (total, present) = (totals[0], totals[1]);
            if total > present {
                findings.push(finding(
                    FindingKind::NullEndpoint,
                    &e.table,
                    column,
                    Some(label),
                    format!(
                        "`{}.{column}`: {} of {total} values are null",
                        e.table,
                        total - present
                    ),
                ));
            }
            if missing > 0 {
                findings.push(finding(
                    FindingKind::MissingEndpoint,
                    &e.table,
                    column,
                    Some(label),
                    format!(
                        "`{}.{column}`: {missing} of {total} values are not in `{}.{}`",
                        e.table, node.table, node.key
                    ),
                ));
            }
        }
    }
    Ok(findings)
}

/// An engine over the session's pinned tables, reading Lance lazily.
///
/// CSR adjacencies stay in memory so browsing never changes the source dataset.
pub async fn engine(source: &Source) -> Result<CypherEngine> {
    engine_with_csr(source, true).await
}

/// Build an engine over `source` with explicit CSR toggle, registering both graph labels and raw table names.
pub async fn engine_with_csr(source: &Source, use_csr: bool) -> Result<CypherEngine> {
    let mapping = source.mapping.as_ref().context("Graph mapping missing")?;
    let snapshot = GraphSnapshot {
        mapping: Some(mapping.clone()),
        tables: source
            .tables
            .iter()
            .map(|table| PinnedTable {
                name: table.name.clone(),
                path: table.path.clone(),
                version: table.version,
            })
            .collect(),
    };
    let (config, mut sources) = snapshot.open(&HashMap::new()).await?;
    // Register each raw table name as well (without shadowing mapped labels) so SQL can query
    // either the Lance table name (`people`) or the mapped graph label (`person`).
    let mut by_uri = HashMap::new();
    for src in sources.values() {
        if let EngineSource::Lance { uri, .. } = src {
            by_uri.entry(uri.clone()).or_insert_with(|| src.clone());
        }
    }
    for table in &source.tables {
        let key = table.name.to_lowercase();
        if let std::collections::hash_map::Entry::Vacant(slot) = sources.entry(key) {
            let entry = match by_uri.get(&table.path) {
                Some(existing) => existing.clone(),
                None => pinned(table).await?,
            };
            slot.insert(entry);
        }
    }
    let options = EngineOptions {
        use_csr,
        // Browsing stays read-only: never load or write stored CSR files.
        persist_csr: PersistCsr::Off,
        ..Default::default()
    };
    Ok(CypherEngine::with_options(config, sources, options).await?)
}

/// A keyless group's only common properties are its endpoints; row properties live in the pager.
fn edge_entity(source: &Source, edge: &EdgeMapping, props: &Value) -> Option<Entity> {
    let ends = [
        (&*edge.source_type, &*edge.source),
        (&*edge.target_type, &*edge.target),
    ];
    if let Some(key) = &edge.key {
        return entity(source, &edge.label, &edge.table, key, props, Some(ends));
    }
    let a = property(props, &edge.source)
        .filter(|v| !v.is_null())?
        .clone();
    let b = property(props, &edge.target)
        .filter(|v| !v.is_null())?
        .clone();
    let pair = serde_json::json!([a, b]);
    Some(Entity {
        id: entity_id(&source.source_id, &edge.label, &pair),
        label: edge.label.clone(),
        table: edge.table.clone(),
        key: pair,
        properties: BTreeMap::from([
            (edge.source.clone(), a.clone()),
            (edge.target.clone(), b.clone()),
        ]),
        source: Some(entity_id(&source.source_id, &edge.source_type, &a)),
        target: Some(entity_id(&source.source_id, &edge.target_type, &b)),
    })
}

/// Entity properties keep the table's column names and order.
fn entity(
    source: &Source,
    label: &str,
    table: &str,
    key: &str,
    props: &Value,
    ends: Option<[(&str, &str); 2]>,
) -> Option<Entity> {
    let key = property(props, key).filter(|k| !k.is_null())?.clone();
    let end = |(label, column): (&str, &str)| {
        let key = property(props, column).filter(|k| !k.is_null())?;
        Some(entity_id(&source.source_id, label, key))
    };
    let (start, finish) = match ends {
        Some([a, b]) => (Some(end(a)?), Some(end(b)?)),
        None => (None, None),
    };
    Some(Entity {
        id: entity_id(&source.source_id, label, &key),
        label: label.into(),
        table: table.into(),
        key,
        properties: mapped_table(source, table)
            .ok()?
            .fields
            .iter()
            .map(|f| {
                let mut value = property(props, &f.name).cloned().unwrap_or(Value::Null);
                if let Some(n) = vector_dimension(f) {
                    omit_vector(&mut value, n);
                }
                (f.name.clone(), value)
            })
            .collect(),
        source: start,
        target: finish,
    })
}

/// Vectors stay out of entity properties: one is tens of KB as JSON, nothing in the graph or
/// results reads it, and the Embeddings view reads its own. A note keeps its presence visible.
fn omit_vector(value: &mut Value, dimension: usize) {
    if !value.is_null() {
        *value = Value::String(format!("vector · {dimension} floats"));
    }
}

/// `embedding::dimension` for a described column, whose type Arrow wrote as
/// `FixedSizeList(768 x Float32)`.
fn vector_dimension(field: &Field) -> Option<usize> {
    let (size, item) = field
        .data_type
        .strip_prefix("FixedSizeList(")?
        .strip_suffix(')')?
        .split_once(" x ")?;
    let size: usize = size.parse().ok()?;
    (size >= crate::embedding::MIN_DIMENSION as usize && item.starts_with("Float")).then_some(size)
}

/// A Cypher identifier for a label or column, so names with spaces or that match keywords work.
fn quote(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

/// A key column in a `WHERE … IN $keys` read. The engine binds integer lists as Int64 and cannot
/// test a UInt64 column against them, so those columns are read through `toInteger`.
fn key_ref(source: &Source, table: &str, var: &str, column: &str) -> Result<String> {
    let unsigned = mapped_table(source, table)?
        .fields
        .iter()
        .any(|f| f.name == column && f.data_type == "UInt64");
    let column = format!("{var}.{}", quote(column));
    Ok(if unsigned {
        format!("toInteger({column})")
    } else {
        column
    })
}

/// `values` renders 64-bit integers as strings; the engine compares them as integers.
fn key_values(source: &Source, table: &str, column: &str, keys: Vec<Value>) -> Result<Value> {
    let integer = mapped_table(source, table)?
        .fields
        .iter()
        .any(|f| f.name == column && matches!(f.data_type.as_str(), "Int64" | "UInt64"));
    Ok(Value::Array(
        keys.into_iter()
            .map(|k| match (&k, integer) {
                (Value::String(s), true) => s.parse::<i64>().map(Value::from).unwrap_or(k),
                _ => k,
            })
            .collect(),
    ))
}

async fn fetch(
    engine: &CypherEngine,
    query: &str,
    params: HashMap<String, Value>,
) -> Result<Vec<BTreeMap<String, Value>>> {
    let batches: Vec<_> = engine
        .execute_stream(query, params)
        .await?
        .try_collect()
        .await?;
    Ok(batches.iter().flat_map(values::rows).collect())
}

/// `RETURN x` arrives as flat `x.<column>` (node) or `x__<column>` (relationship) columns.
fn unprefixed(row: BTreeMap<String, Value>, prefix: &str) -> Value {
    row.into_iter()
        .filter_map(|(k, v)| Some((k.strip_prefix(prefix)?.to_string(), v)))
        .collect::<serde_json::Map<_, _>>()
        .into()
}

fn parse_id(id: &str) -> Result<(String, Value)> {
    let (_, label, key): (String, String, Value) = serde_json::from_str(id)?;
    Ok((label, key))
}

/// Fetch entities named only by key, through the same pinned engine.
async fn lookup(
    engine: &CypherEngine,
    source: &Source,
    wanted: &HashSet<String>,
    nodes: bool,
    found: &mut HashMap<String, Entity>,
) -> Result<()> {
    let mapping = source.mapping.as_ref().context("Graph mapping missing")?;
    let mut keys: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for id in wanted.iter().filter(|id| !found.contains_key(*id)) {
        let (label, key) = parse_id(id)?;
        keys.entry(label).or_default().push(key);
    }
    for (label, keys) in keys {
        let built: Vec<Entity> = if nodes {
            let n = (mapping.nodes.iter())
                .find(|n| n.label.eq_ignore_ascii_case(&label))
                .context("Result entity type is not mapped")?;
            let query = format!(
                "MATCH (x:{}) WHERE {} IN $keys RETURN x",
                quote(&n.label),
                key_ref(source, &n.table, "x", &n.key)?
            );
            let keys = key_values(source, &n.table, &n.key, keys)?;
            let rows = fetch(engine, &query, HashMap::from([("keys".into(), keys)])).await?;
            rows.into_iter()
                .filter_map(|row| {
                    entity(
                        source,
                        &n.label,
                        &n.table,
                        &n.key,
                        &unprefixed(row, "x."),
                        None,
                    )
                })
                .collect()
        } else {
            let e = (mapping.edges.iter())
                .find(|e| e.label.eq_ignore_ascii_case(&label))
                .context("Result entity type is not mapped")?;
            if e.key.is_none() {
                let from = mapping
                    .nodes
                    .iter()
                    .find(|n| n.label.eq_ignore_ascii_case(&e.source_type))
                    .context("Source type missing")?;
                let to = mapping
                    .nodes
                    .iter()
                    .find(|n| n.label.eq_ignore_ascii_case(&e.target_type))
                    .context("Target type missing")?;
                for chunk in keys.chunks(64) {
                    let mut conditions = vec![];
                    let mut params = HashMap::new();
                    for (i, key) in chunk.iter().enumerate() {
                        let pair = key
                            .as_array()
                            .filter(|v| v.len() == 2)
                            .context("Invalid relationship endpoints")?;
                        params.insert(
                            format!("a{i}"),
                            key_values(source, &from.table, &from.key, vec![pair[0].clone()])?[0]
                                .clone(),
                        );
                        params.insert(
                            format!("b{i}"),
                            key_values(source, &to.table, &to.key, vec![pair[1].clone()])?[0]
                                .clone(),
                        );
                        conditions.push(format!(
                            "(x.{} = $a{i} AND x.{} = $b{i})",
                            quote(&e.source),
                            quote(&e.target)
                        ));
                    }
                    let text = format!("MATCH (:{})-[x:{}]->(:{}) WHERE {} RETURN DISTINCT x.{} AS from_key, x.{} AS to_key",quote(&e.source_type),quote(&e.label),quote(&e.target_type),conditions.join(" OR "),quote(&e.source),quote(&e.target));
                    for row in fetch(engine, &text, params).await? {
                        let props = serde_json::json!({e.source.clone():row.get("from_key"),e.target.clone():row.get("to_key")});
                        if let Some(value) = edge_entity(source, e, &props) {
                            found.entry(value.id.clone()).or_insert(value);
                        }
                    }
                }
                continue;
            }
            let query = format!(
                "MATCH (:{})-[x:{}]->(:{}) WHERE {} IN $keys RETURN x",
                quote(&e.source_type),
                quote(&e.label),
                quote(&e.target_type),
                key_ref(source, &e.table, "x", e.key.as_ref().unwrap())?
            );
            let keys = key_values(source, &e.table, e.key.as_ref().unwrap(), keys)?;
            let rows = fetch(engine, &query, HashMap::from([("keys".into(), keys)])).await?;
            rows.into_iter()
                .filter_map(|row| edge_entity(source, e, &unprefixed(row, "x__")))
                .collect()
        };
        for built in built {
            found.entry(built.id.clone()).or_insert(built);
        }
    }
    Ok(())
}

/// One entity by ID, read from the pinned source rather than trusted from the renderer.
pub async fn inspect(engine: &CypherEngine, source: &Source, id: &str) -> Result<Entity> {
    let mapping = source.mapping.as_ref().context("Open the graph first")?;
    let (label, _) = parse_id(id).context("Invalid entity ID")?;
    let node = mapping
        .nodes
        .iter()
        .any(|n| n.label.eq_ignore_ascii_case(&label));
    let mut found = HashMap::new();
    lookup(
        engine,
        source,
        &HashSet::from([id.to_string()]),
        node,
        &mut found,
    )
    .await?;
    found
        .remove(id)
        .context("Entity is no longer available in this source")
}

/// Up to `count` node IDs from global row position `position` (node tables in mapping order,
/// rows in table order), and how many rows were read.
async fn seed_ids(
    source: &Source,
    mut position: usize,
    count: usize,
) -> Result<(usize, Vec<String>)> {
    let mapping = source.mapping.as_ref().context("Graph mapping missing")?;
    for n in &mapping.nodes {
        let table = mapped_table(source, &n.table)?;
        let rows = table.rows.unwrap_or(0);
        if position >= rows {
            position -= rows;
            continue;
        }
        let sql = SqlEngine::with_graph(
            GraphConfig::default(),
            HashMap::from([("seed".into(), pinned(table).await?)]),
            EngineOptions {
                target_partitions: Some(1),
                ..Default::default()
            },
        )
        .await?;
        let key = n.key.replace('"', "\"\"");
        let batch = sql
            .execute(
                &format!(
                    "SELECT \"{key}\" AS seed_key FROM seed LIMIT {} OFFSET {position}",
                    count.min(rows - position)
                ),
                HashMap::new(),
            )
            .await?;
        let rows = values::rows(&batch);
        let ids = (rows.iter())
            .filter_map(|row| row.get("seed_key").filter(|k| !k.is_null()))
            .map(|key| entity_id(&source.source_id, &n.label, key))
            .collect();
        return Ok((rows.len(), ids));
    }
    Ok((0, vec![]))
}

/// Neighbours of `ids` as (frontier node, neighbour) pairs, at most `cap` per query, and whether
/// any query reached that cap. `outgoing` follows only relationships that start at the frontier.
async fn neighbors(
    engine: &CypherEngine,
    source: &Source,
    ids: &[String],
    cap: usize,
    outgoing: bool,
    shared: bool,
) -> Result<(Vec<(String, String)>, bool)> {
    let mapping = source.mapping.as_ref().context("Graph mapping missing")?;
    let node = |label: &str| {
        mapping
            .nodes
            .iter()
            .find(|n| n.label.eq_ignore_ascii_case(label))
    };
    let mut keys: HashMap<String, Vec<Value>> = HashMap::new();
    for id in ids {
        let (label, key) = parse_id(id)?;
        keys.entry(label.to_lowercase()).or_default().push(key);
    }
    let (mut pairs, mut full) = (vec![], false);
    for e in &mapping.edges {
        let (Some(s), Some(t)) = (node(&e.source_type), node(&e.target_type)) else {
            continue;
        };
        // Outgoing from a frontier source node, then incoming to a frontier target node.
        for (from, from_var) in [(s, "a"), (t, "b")] {
            if outgoing && from_var == "b" {
                continue;
            }
            let Some(frontier) = keys.get(&from.label.to_lowercase()) else {
                continue;
            };
            // A shared cap bounds the pairs read across every type and side, not each read.
            let limit = if shared { cap - pairs.len() } else { cap };
            if limit == 0 {
                full = true;
                break;
            }
            let query = format!(
                "MATCH (a:{})-[:{}]->(b:{}) WHERE {} IN $keys RETURN DISTINCT a.{} AS start_key, b.{} AS end_key LIMIT {limit}",
                quote(&s.label),
                quote(&e.label),
                quote(&t.label),
                key_ref(source, &from.table, from_var, &from.key)?,
                quote(&s.key),
                quote(&t.key)
            );
            let params = HashMap::from([(
                "keys".into(),
                key_values(source, &from.table, &from.key, frontier.clone())?,
            )]);
            let rows = fetch(engine, &query, params).await?;
            full |= rows.len() >= limit;
            for row in rows {
                let (Some(a), Some(b)) = (row.get("start_key"), row.get("end_key")) else {
                    continue;
                };
                let (a, b) = (
                    entity_id(&source.source_id, &s.label, a),
                    entity_id(&source.source_id, &t.label, b),
                );
                pairs.push(if from_var == "a" { (a, b) } else { (b, a) });
            }
        }
    }
    Ok((pairs, full))
}

/// Every relationship among `ids`, up to `cap` plus one so callers can tell the cap was reached.
/// With `per_type`, each relationship type has its own cap, so one type cannot crowd out another.
async fn edges_among(
    engine: &CypherEngine,
    source: &Source,
    ids: &[String],
    cap: usize,
    per_type: bool,
) -> Result<Vec<Entity>> {
    let mapping = source.mapping.as_ref().context("Graph mapping missing")?;
    let mut keys: HashMap<String, Vec<Value>> = HashMap::new();
    for id in ids {
        let (label, key) = parse_id(id)?;
        keys.entry(label.to_lowercase()).or_default().push(key);
    }
    let node = |label: &str| {
        mapping
            .nodes
            .iter()
            .find(|n| n.label.eq_ignore_ascii_case(label))
    };
    let mut edges = vec![];
    for e in &mapping.edges {
        let (Some(s), Some(t)) = (node(&e.source_type), node(&e.target_type)) else {
            continue;
        };
        let (Some(a), Some(b)) = (
            keys.get(&s.label.to_lowercase()),
            keys.get(&t.label.to_lowercase()),
        ) else {
            continue;
        };
        let used = if per_type { 0 } else { edges.len() };
        if used > cap {
            continue;
        }
        let projection = if e.key.is_none() {
            format!(
                "DISTINCT r.{} AS from_key, r.{} AS to_key",
                quote(&e.source),
                quote(&e.target)
            )
        } else {
            "r".into()
        };
        let query = format!(
            "MATCH (a:{})-[r:{}]->(b:{}) WHERE {} IN $a AND {} IN $b RETURN {projection} LIMIT {}",
            quote(&s.label),
            quote(&e.label),
            quote(&t.label),
            key_ref(source, &s.table, "a", &s.key)?,
            key_ref(source, &t.table, "b", &t.key)?,
            cap + 1 - used
        );
        let params = HashMap::from([
            ("a".into(), key_values(source, &s.table, &s.key, a.clone())?),
            ("b".into(), key_values(source, &t.table, &t.key, b.clone())?),
        ]);
        for row in fetch(engine, &query, params).await? {
            let props = if e.key.is_none() {
                serde_json::json!({e.source.clone():row.get("from_key"),e.target.clone():row.get("to_key")})
            } else {
                unprefixed(row, "r__")
            };
            edges.extend(edge_entity(source, e, &props));
        }
    }
    let mut seen = HashSet::new();
    edges.retain(|e| seen.insert(e.id.clone()));
    Ok(edges)
}

pub const MAX_PATH_STEPS: usize = 6;
pub const MAX_PATHS: usize = 25;
/// Relationships read per type among a route's nodes. Routes have at most 150 steps, so this
/// bounds the rows (and their properties) held in memory while leaving room for parallel ones.
const ROUTE_EDGES: usize = 1_000;
/// Nodes a path search may reach, and neighbour pairs it may read per level across all
/// relationship types, before it stops and asks for a smaller step limit.
const PATH_VISIT_LIMIT: usize = 100_000;

/// Shortest routes between two nodes across every mapped relationship type. The search grows
/// outward from `from` one level at a time; each level is one neighbour read per relationship
/// type and side, so a route may mix types (Person -KNOWS- Person -OWNS- Vehicle).
pub async fn find_paths(
    engine: &CypherEngine,
    source: &Source,
    request: &PathRequest,
) -> Result<PathResult> {
    let started = Instant::now();
    ensure!(
        (1..=MAX_PATH_STEPS).contains(&request.steps),
        "Choose between 1 and {MAX_PATH_STEPS} steps"
    );
    ensure!(request.from != request.to, "Choose two different nodes");
    let mapping = source.mapping.as_ref().context("Open the graph first")?;
    for id in [&request.from, &request.to] {
        let (owner, label, _): (String, String, Value) =
            serde_json::from_str(id).context("Invalid entity ID")?;
        ensure!(
            owner == source.source_id
                && mapping
                    .nodes
                    .iter()
                    .any(|n| n.label.eq_ignore_ascii_case(&label)),
            "Find path needs two nodes from this source"
        );
    }
    // Each reached node's parents: the nodes one level nearer `from` that lead to it.
    let mut parents: HashMap<String, Vec<String>> = HashMap::from([(request.from.clone(), vec![])]);
    let mut frontier = vec![request.from.clone()];
    let (mut steps, mut capped) = (None, false);
    for step in 1..=request.steps {
        if frontier.is_empty() {
            break;
        }
        let (pairs, full) = neighbors(
            engine,
            source,
            &frontier,
            PATH_VISIT_LIMIT,
            request.outgoing,
            true,
        )
        .await?;
        let mut level: HashMap<String, Vec<String>> = HashMap::new();
        let (mut next, mut seen) = (vec![], HashSet::new());
        for (from, to) in pairs {
            // Parallel relationships repeat a pair; a set keeps high fan-in linear.
            if parents.contains_key(&to) || !seen.insert((from.clone(), to.clone())) {
                continue;
            }
            let found = level.entry(to.clone()).or_default();
            if found.is_empty() {
                next.push(to);
            }
            found.push(from);
        }
        parents.extend(level);
        if parents.contains_key(&request.to) {
            // A capped read on the last level may have missed other routes of the same length.
            (steps, capped) = (Some(step), full);
            break;
        }
        ensure!(
            !full && parents.len() <= PATH_VISIT_LIMIT,
            "The search reached {PATH_VISIT_LIMIT} nodes within {step} steps without a route; lower the step limit"
        );
        frontier = next;
    }
    let Some(steps) = steps else {
        return Ok(PathResult {
            elapsed_ms: started.elapsed().as_millis(),
            ..Default::default()
        });
    };
    let cap = if request.all { MAX_PATHS } else { 1 };
    let mut found = vec![];
    routes(&parents, &request.to, &mut vec![], cap + 1, &mut found);
    let more = found.len() > cap || capped;
    found.truncate(cap);
    // Each route step, as (nearer `from`, nearer `to`).
    let hops: HashSet<(&str, &str)> = found
        .iter()
        .flat_map(|route| route.windows(2).map(|w| (w[0].as_str(), w[1].as_str())))
        .collect();
    let mut order: Vec<String> = vec![];
    for id in found.iter().flatten() {
        if !order.contains(id) {
            order.push(id.clone());
        }
    }
    let mut taken = HashSet::new();
    let mut edges = edges_among(engine, source, &order, ROUTE_EDGES, true).await?;
    // A type over its budget had relationships left unread. All routes keep parallel ones, so
    // the result says so; one route draws a single relationship per step either way.
    let mut per_type: HashMap<String, usize> = HashMap::new();
    edges.retain(|e| {
        let n = per_type.entry(e.label.clone()).or_default();
        *n += 1;
        *n <= ROUTE_EDGES
    });
    let truncated = request.all && per_type.values().any(|&n| n > ROUTE_EDGES);
    edges.retain(|e| {
        let (Some(a), Some(b)) = (e.source.as_deref(), e.target.as_deref()) else {
            return false;
        };
        let hop = if hops.contains(&(a, b)) {
            (a, b)
        } else if !request.outgoing && hops.contains(&(b, a)) {
            (b, a)
        } else {
            return false;
        };
        // One shortest route draws one relationship per step; all routes keep parallel ones.
        request.all || taken.insert((hop.0.to_string(), hop.1.to_string()))
    });
    let drawn: HashSet<(&str, &str)> = edges
        .iter()
        .filter_map(|e| Some((e.source.as_deref()?, e.target.as_deref()?)))
        .flat_map(|(a, b)| [(a, b), (b, a)])
        .collect();
    ensure!(
        hops.iter().all(|hop| drawn.contains(hop)),
        "Too many relationships between the route's nodes to draw it"
    );
    let mut nodes = HashMap::new();
    lookup(
        engine,
        source,
        &order.iter().cloned().collect(),
        true,
        &mut nodes,
    )
    .await?;
    Ok(PathResult {
        graph: Graph {
            nodes: order.iter().filter_map(|id| nodes.remove(id)).collect(),
            edges,
            truncated,
        },
        paths: found.len(),
        more,
        steps: Some(steps),
        elapsed_ms: started.elapsed().as_millis(),
    })
}

/// Routes ending at `at`, read back through `parents`, until `cap` are found; each runs from the
/// search start to the target.
fn routes(
    parents: &HashMap<String, Vec<String>>,
    at: &str,
    tail: &mut Vec<String>,
    cap: usize,
    found: &mut Vec<Vec<String>>,
) {
    if found.len() >= cap {
        return;
    }
    tail.push(at.to_string());
    match parents.get(at).map(Vec::as_slice) {
        Some([]) | None => found.push(tail.iter().rev().cloned().collect()),
        Some(previous) => {
            for p in previous {
                routes(parents, p, tail, cap, found);
            }
        }
    }
    tail.pop();
}

/// A seeded breadth-first sample, read on demand: only the sampled nodes and the edges among
/// them are fetched. It preserves real direction and parallel edges, and continues across
/// components until `limit` nodes are chosen; edges are capped at twice that.
pub async fn sample(
    engine: &CypherEngine,
    source: &Source,
    seed: usize,
    limit: usize,
) -> Result<Graph> {
    ensure!(
        (1..=5000).contains(&limit),
        "Graph node limit must be between 1 and 5000"
    );
    let mapping = source
        .mapping
        .as_ref()
        .context("Load a valid graph mapping first")?;
    let mut total = 0;
    for n in &mapping.nodes {
        total += mapped_table(source, &n.table)?.rows.unwrap_or(0);
    }
    if total == 0 {
        return Ok(Graph::default());
    }
    let (mut order, mut chosen) = (vec![], HashSet::new());
    let (mut position, mut scanned, mut seeds) =
        (seed % total, 0, std::collections::VecDeque::new());
    let mut frontier: Vec<String> = vec![];
    while order.len() < limit {
        if frontier.is_empty() {
            while frontier.is_empty() {
                if seeds.is_empty() {
                    if scanned >= total {
                        break;
                    }
                    let (read, ids) =
                        seed_ids(source, position, limit.min(total - scanned)).await?;
                    if read == 0 {
                        break;
                    }
                    (scanned, position) = (scanned + read, (position + read) % total);
                    seeds.extend(ids);
                }
                if let Some(id) = seeds.pop_front().filter(|id| !chosen.contains(id)) {
                    chosen.insert(id.clone());
                    order.push(id.clone());
                    frontier.push(id);
                }
            }
            if frontier.is_empty() {
                break;
            }
        }
        let mut adjacent: HashMap<&str, Vec<String>> = HashMap::new();
        let (pairs, _) = neighbors(engine, source, &frontier, limit * 2, false, false).await?;
        for (a, b) in &pairs {
            adjacent.entry(a).or_default().push(b.clone());
        }
        let mut next = vec![];
        for id in &frontier {
            for to in adjacent.get(id.as_str()).into_iter().flatten() {
                if order.len() < limit && chosen.insert(to.clone()) {
                    order.push(to.clone());
                    next.push(to.clone());
                }
            }
        }
        frontier = next;
    }
    // Every edge among the chosen nodes, not only the ones the walk followed.
    let mut edges = edges_among(engine, source, &order, limit * 2, false).await?;
    let mut found = HashMap::new();
    lookup(engine, source, &chosen, true, &mut found).await?;
    let truncated = order.len() < total || edges.len() > limit * 2;
    edges.truncate(limit * 2);
    Ok(Graph {
        nodes: order.iter().filter_map(|id| found.remove(id)).collect(),
        edges,
        truncated,
    })
}

fn collect_entities(
    kind: &DataType,
    value: &Value,
    source: &Source,
    nodes: &mut HashSet<String>,
    edges: &mut HashSet<String>,
    found: &mut HashMap<String, Entity>,
) {
    match kind {
        DataType::Struct(fields) => {
            if let Some(entity_kind) = fields
                .first()
                .and_then(|f| f.metadata().get("lance_csr.entity"))
            {
                let label = value
                    .get("__lance_csr_identity")
                    .and_then(|v| v.get("label"))
                    .and_then(Value::as_str);
                let props = value.get("__lance_csr_properties");
                if let (Some(label), Some(props), Some(mapping)) = (label, props, &source.mapping) {
                    let built = if entity_kind == "node" {
                        mapping
                            .nodes
                            .iter()
                            .find(|n| n.label.eq_ignore_ascii_case(label))
                            .and_then(|n| entity(source, &n.label, &n.table, &n.key, props, None))
                    } else if entity_kind == "relationship" {
                        mapping
                            .edges
                            .iter()
                            .find(|e| e.label.eq_ignore_ascii_case(label))
                            .and_then(|e| edge_entity(source, e, props))
                    } else {
                        None
                    };
                    if let Some(built) = built {
                        let ids = if entity_kind == "node" {
                            &mut *nodes
                        } else {
                            &mut *edges
                        };
                        ids.insert(built.id.clone());
                        found.entry(built.id.clone()).or_insert(built);
                    }
                }
            }
            for f in fields {
                collect_entities(
                    f.data_type(),
                    value.get(f.name()).unwrap_or(&Value::Null),
                    source,
                    nodes,
                    edges,
                    found,
                );
            }
        }
        DataType::List(f) | DataType::LargeList(f) | DataType::FixedSizeList(f, _) => {
            if let Some(values) = value.as_array() {
                for v in values {
                    collect_entities(f.data_type(), v, source, nodes, edges, found);
                }
            }
        }
        _ => {}
    }
}

fn property<'a>(properties: &'a Value, key: &str) -> Option<&'a Value> {
    properties
        .as_object()?
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(key))
        .map(|(_, value)| value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::array::{Int64Array, RecordBatch, RecordBatchIterator};
    use lance::dataset::{Dataset, WriteMode, WriteParams};

    #[test]
    fn vector_dimension_reads_described_float_lists_only() {
        let field = |data_type: &str| Field {
            name: "v".into(),
            data_type: data_type.into(),
            nullable: true,
            children: vec![],
        };
        assert_eq!(
            vector_dimension(&field("FixedSizeList(768 x Float32)")),
            Some(768)
        );
        assert_eq!(
            vector_dimension(&field("FixedSizeList(4096 x Float16)")),
            Some(4096)
        );
        assert_eq!(
            vector_dimension(&field("FixedSizeList(2 x Float64)")),
            None,
            "a location"
        );
        assert_eq!(vector_dimension(&field("FixedSizeList(768 x Int32)")), None);
        assert_eq!(vector_dimension(&field("List(Float32)")), None);
    }

    #[test]
    fn error_body_reports_engine_error_kinds() {
        let syntax =
            anyhow::Error::from(parse_cypher_query("MATCH (n:Person RETURN n").unwrap_err())
                .context("Query failed");
        assert_eq!(
            error_body(&syntax),
            serde_json::json!({
                "error": "Syntax error at line 1, column 17: expected '{' or ')', found 'RETURN'",
                "kind": "syntax",
                "line": 1,
                "column": 17,
            })
        );
        let write = anyhow::Error::from(
            parse_cypher_query("MATCH (n:Person)\nSET n.age = 1 RETURN n").unwrap_err(),
        );
        let body = error_body(&write);
        assert_eq!(body["kind"], "unsupported");
        assert_eq!(
            body["error"],
            "SET isn't supported: DataProbe runs read-only queries."
        );
        assert!(body["detail"]
            .as_str()
            .unwrap()
            .contains("line 2, column 1"));
        let call = anyhow::Error::from(
            parse_cypher_query("CALL db.labels() YIELD label RETURN label").unwrap_err(),
        );
        assert_eq!(
            error_body(&call)["error"],
            "CALL isn't supported: DataProbe doesn't run subqueries or procedures."
        );
        assert_eq!(
            error_body(&anyhow::anyhow!("Query text exceeds 16 KiB")),
            serde_json::json!({ "error": "Query text exceeds 16 KiB" })
        );
    }

    #[tokio::test]
    async fn seed_reads_pin_versions_and_quote_column_names() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let path = root.join("people.lance");
        let key = "Person\"ID";
        let batch = RecordBatch::try_from_iter(vec![(
            key,
            std::sync::Arc::new(Int64Array::from(vec![1, 2, 3])) as arrow::array::ArrayRef,
        )])?;
        Dataset::write(
            RecordBatchIterator::new([Ok(batch.clone())], batch.schema()),
            path.to_str().unwrap(),
            None,
        )
        .await?;
        let mut source = crate::source::open(&root, &path, &root.join("config")).await?;
        source.mapping = Some(Mapping {
            version: 1,
            nodes: vec![NodeMapping {
                label: "Person".into(),
                table: "people".into(),
                key: key.into(),
                display: None,
            }],
            edges: vec![],
        });
        // The newer head must not affect discovery metadata, readiness, seeding or queries.
        Dataset::write(
            RecordBatchIterator::new([Ok(batch.slice(0, 1))], batch.schema()),
            path.to_str().unwrap(),
            Some(WriteParams {
                mode: WriteMode::Overwrite,
                ..Default::default()
            }),
        )
        .await?;
        let readiness = crate::inspection::inspect(&source).await?;
        assert_eq!(readiness["tables"][0]["rows"], 3);
        let (read, ids) = seed_ids(&source, 1, 1).await?;
        assert_eq!(read, 1);
        assert_eq!(
            ids,
            vec![entity_id(
                &source.source_id,
                "Person",
                &serde_json::json!("2")
            )]
        );
        let graph = engine(&source).await?;
        let count = graph
            .execute("MATCH (n:Person) RETURN count(*) AS total", HashMap::new())
            .await?;
        assert_eq!(values::rows(&count)[0]["total"], "3");
        source.tables[0].version = 99;
        assert!(engine(&source).await.is_err());
        Ok(())
    }
}
