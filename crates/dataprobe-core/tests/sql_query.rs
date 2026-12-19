use dataprobe_core::{fixture, model::*, query, source, Service};
use lance_csr::SqlEngine;
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

fn sql_input(
    source: &Source,
    sql: &str,
    request_id: &str,
    parameters: BTreeMap<String, QueryParameter>,
) -> QueryInput {
    QueryInput {
        source: source.clone(),
        query: sql.into(),
        request_id: request_id.into(),
        node_limit: 500,
        parameters,
    }
}

#[tokio::test]
async fn sql_queries_match_cypher_and_enforce_read_only() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let demo = root.join("demo");
    let config = root.join("config");
    fixture::generate(&demo).await?;
    let opened = source::open(&root, &demo, &config).await?;

    // Raw Lance table name (`people`) and mapped graph label (`person`) both resolve.
    for table in ["people", "person"] {
        let count = query::execute_sql(sql_input(
            &opened,
            &format!("SELECT COUNT(*) AS total FROM {table}"),
            "count",
            Default::default(),
        ))
        .await?;
        assert_eq!(count.rows[0]["total"], "24");
        assert!(count.graph.nodes.is_empty());
    }

    // Exact 64-bit integer parameter binding (mirrors Cypher exact-bound test).
    let mut params = BTreeMap::new();
    params.insert(
        "id".into(),
        QueryParameter {
            kind: "integer".into(),
            value: "9007199254740993".into(),
        },
    );
    let bound = query::execute_sql(sql_input(
        &opened,
        "SELECT id, name FROM people WHERE external_id = $id",
        "bound",
        params,
    ))
    .await?;
    assert_eq!(bound.total_rows, 1);
    assert_eq!(bound.rows[0]["id"], "1");

    // Vanilla SQL JOIN across node and edge tables.
    let joined = query::execute_sql(sql_input(
        &opened,
        "SELECT a.id AS src_id, a.name AS person, b.id AS dst_id, b.name AS friend \
         FROM people a \
         JOIN knows k ON a.id = k.src \
         JOIN people b ON b.id = k.dst \
         ORDER BY a.id, b.id \
         LIMIT 5",
        "join",
        Default::default(),
    ))
    .await?;
    assert_eq!(joined.total_rows, 5);

    // GRAPH_TABLE returning path populates the graph canvas just like Cypher.
    let graph_rows = query::execute_sql(sql_input(
        &opened,
        "SELECT * FROM GRAPH_TABLE ( \
            MATCH path = (a:Person)-[r:KNOWS]->(b:Person) \
            COLUMNS (path) \
         ) LIMIT 5",
        "graph-table-entities",
        Default::default(),
    ))
    .await?;
    assert_eq!(graph_rows.total_rows, 5);
    assert_eq!(graph_rows.graph.edges.len(), 5);
    assert!(!graph_rows.graph.nodes.is_empty());

    // Rows stop at the node limit, keeping the query's order, even with a trailing semicolon.
    let capped = query::execute_sql(QueryInput {
        node_limit: 3,
        ..sql_input(
            &opened,
            "SELECT id FROM people ORDER BY id DESC;",
            "capped",
            Default::default(),
        )
    })
    .await?;
    assert_eq!(capped.total_rows, 3);
    assert_eq!(capped.rows[0]["id"], "24");
    assert!(capped.truncated, "more rows than the node limit");
    // A query with its own LIMIT still runs, under its own limit.
    let own_limit = query::execute_sql(QueryInput {
        node_limit: 3,
        ..sql_input(
            &opened,
            "SELECT id FROM people ORDER BY id LIMIT 2 -- first two",
            "own-limit",
            Default::default(),
        )
    })
    .await?;
    assert_eq!(own_limit.total_rows, 2);
    assert!(!own_limit.truncated);

    // Read-only enforcement rejects DDL, DML, and SET.
    for write_sql in [
        "DELETE FROM people",
        "INSERT INTO people VALUES (999, 'X', 1, NULL)",
        "CREATE TABLE scratch AS SELECT 1",
        "DROP TABLE people",
        "SET datafusion.execution.batch_size = 1",
    ] {
        assert!(
            query::execute_sql(sql_input(&opened, write_sql, "write", Default::default()))
                .await
                .is_err(),
            "Expected read-only rejection for: {write_sql}"
        );
    }

    // Syntax error surfaces line/column for editor diagnostics.
    let bad = query::execute_sql(sql_input(
        &opened,
        "SELECT * FORM people",
        "syntax",
        Default::default(),
    ))
    .await
    .unwrap_err();
    let body = query::error_body(&bad);
    assert_eq!(body["kind"], "syntax", "unexpected error body: {body}");
    assert!(body["line"].as_u64().is_some_and(|l| l >= 1), "{body}");
    assert!(body["column"].as_u64().is_some_and(|c| c >= 1), "{body}");

    // Read-only guarantee: no Lance version bumps and no persisted CSR files.
    let after = source::open(&root, &demo, &config).await?;
    assert!(after.tables.iter().all(|t| t.version == 1));
    assert!(!demo.join("knows.lance/_lance_csr").exists());
    Ok(())
}

#[tokio::test]
async fn sql_with_use_csr_false_matches_use_csr_true_for_joins_and_graph_table(
) -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let demo = root.join("demo");
    let config = root.join("config");
    fixture::generate(&demo).await?;
    let opened = source::open(&root, &demo, &config).await?;

    let csr_engine = Arc::new(query::engine_with_csr(&opened, true).await?);
    let join_engine = Arc::new(query::engine_with_csr(&opened, false).await?);

    // 1. Multi-hop GRAPH_TABLE traversal: CSR plan vs vanilla join plan produce identical rows.
    let two_hop_graph_table = "SELECT g.a_id, g.c_id, COUNT(*) AS paths \
         FROM GRAPH_TABLE ( \
             MATCH (a:Person)-[:KNOWS]->(b:Person)-[:KNOWS]->(c:Person) \
             COLUMNS (a.id AS a_id, c.id AS c_id) \
         ) g \
         GROUP BY g.a_id, g.c_id \
         ORDER BY g.a_id, g.c_id";

    let csr_res = query::run_sql(
        sql_input(&opened, two_hop_graph_table, "csr-2hop", Default::default()),
        &csr_engine,
    )
    .await?;
    let join_res = query::run_sql(
        sql_input(
            &opened,
            two_hop_graph_table,
            "join-2hop",
            Default::default(),
        ),
        &join_engine,
    )
    .await?;
    assert!(!csr_res.rows.is_empty());
    assert_eq!(csr_res.rows, join_res.rows);

    // Verify physical plans actually differ: CSR uses CsrExpandExec, use_csr=false uses vanilla joins.
    let csr_plan = SqlEngine::from_engine(csr_engine.clone())
        .explain(two_hop_graph_table, HashMap::new())
        .await?;
    let join_plan = SqlEngine::from_engine(join_engine.clone())
        .explain(two_hop_graph_table, HashMap::new())
        .await?;
    assert!(
        csr_plan.contains("CsrExpandExec"),
        "Expected CsrExpandExec when use_csr=true:\n{csr_plan}"
    );
    assert!(
        !join_plan.contains("CsrExpandExec"),
        "Expected vanilla join plan without CsrExpandExec when use_csr=false:\n{join_plan}"
    );

    // 2. Vanilla SQL JOIN (two hops, enforcing Cypher edge isomorphism k1.edge_id <> k2.edge_id)
    // matches GRAPH_TABLE results under both use_csr=true and use_csr=false.
    let two_hop_vanilla = "SELECT a.id AS a_id, c.id AS c_id, COUNT(*) AS paths \
         FROM people a \
         JOIN knows k1 ON a.id = k1.src \
         JOIN people b ON b.id = k1.dst \
         JOIN knows k2 ON b.id = k2.src \
         JOIN people c ON c.id = k2.dst \
         WHERE k1.edge_id <> k2.edge_id \
         GROUP BY a.id, c.id \
         ORDER BY a.id, c.id";
    let vanilla_csr = query::run_sql(
        sql_input(&opened, two_hop_vanilla, "vanilla-csr", Default::default()),
        &csr_engine,
    )
    .await?;
    let vanilla_no_csr = query::run_sql(
        sql_input(
            &opened,
            two_hop_vanilla,
            "vanilla-no-csr",
            Default::default(),
        ),
        &join_engine,
    )
    .await?;
    assert_eq!(vanilla_csr.rows, vanilla_no_csr.rows);
    assert_eq!(vanilla_no_csr.rows, csr_res.rows);

    // 3. Parameterized GRAPH_TABLE + SQL WHERE works identically with use_csr=false.
    let mut params = BTreeMap::new();
    params.insert(
        "start".into(),
        QueryParameter {
            kind: "integer".into(),
            value: "1".into(),
        },
    );
    let parameterized = "SELECT g.dst_id \
         FROM GRAPH_TABLE ( \
             MATCH (a:Person)-[:KNOWS]->(b:Person) \
             WHERE a.id = $start \
             COLUMNS (b.id AS dst_id) \
         ) g \
         ORDER BY g.dst_id";
    let param_csr = query::run_sql(
        sql_input(&opened, parameterized, "param-csr", params.clone()),
        &csr_engine,
    )
    .await?;
    let param_join = query::run_sql(
        sql_input(&opened, parameterized, "param-join", params),
        &join_engine,
    )
    .await?;
    assert!(!param_csr.rows.is_empty());
    assert_eq!(param_csr.rows, param_join.rows);
    Ok(())
}

#[tokio::test]
async fn service_dispatches_sql_queries_paging_and_saved_sql() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let demo = root.join("demo");
    let config = root.join("config");
    fixture::generate(&demo).await?;
    let service = Service::new(root, config)?;
    let opened = service.dispatch(json!({"op":"open","path":demo})).await?;
    let sid = opened["sessionId"].as_str().unwrap().to_string();

    // Execute SQL through Service RPC.
    let res = service
        .dispatch(json!({
            "op": "query",
            "sessionId": sid,
            "requestId": "sql-rpc-1",
            "language": "sql",
            "query": "SELECT id, name FROM people ORDER BY id"
        }))
        .await?;
    assert_eq!(res["totalRows"], 24);
    assert_eq!(res["rows"].as_array().unwrap().len(), 24);
    assert_eq!(res["rows"][0]["id"], "1");

    // Paging works on retained SQL result.
    let page = service
        .dispatch(json!({
            "op": "page",
            "sessionId": sid,
            "requestId": "sql-rpc-1",
            "offset": 0,
            "records": {
                "search": "",
                "conditions": [{"field": "id", "operator": "equals", "value": "1"}],
                "sort": null
            }
        }))
        .await?;
    assert_eq!(page["matchedRows"], 1);
    assert_eq!(page["rows"][0]["id"], "1");

    // Saved SQL query in a project executes as SQL via savedQueryId.
    let project = service
        .dispatch(json!({
            "op": "project-create",
            "sessionId": sid,
            "name": "SQL project",
            "settings": {"theme": "dark", "nodeLimit": 500},
            "query": "MATCH (n:Person) RETURN n LIMIT 10",
            "sqlQuery": "SELECT COUNT(*) AS total FROM people",
            "layouts": {"schema": "force", "explore": "force"},
            "savedQueries": [{
                "id": "sql-count",
                "name": "Count people (SQL)",
                "language": "sql",
                "query": "SELECT COUNT(*) AS total FROM people WHERE id >= $min_id",
                "parameters": {"min_id": {"type": "integer", "value": "1"}}
            }]
        }))
        .await?;
    let project_sid = project["sessionId"].as_str().unwrap().to_string();
    assert_eq!(
        project["workspace"]["sqlQuery"],
        "SELECT COUNT(*) AS total FROM people"
    );
    let saved_res = service
        .dispatch(json!({
            "op": "query",
            "sessionId": project_sid,
            "requestId": "sql-saved-1",
            "query": "SELECT 0",
            "savedQueryId": "sql-count",
            "parameters": {"min_id": {"type": "integer", "value": "1"}}
        }))
        .await?;
    assert_eq!(saved_res["rows"][0]["total"], "24");
    Ok(())
}

/// A request dropped mid-run, as when the browser reloads during a query, must free the single
/// query slot; before, every later query failed until the server restarted.
#[tokio::test]
async fn dropped_query_request_frees_the_query_slot() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let demo = root.join("demo");
    fixture::generate(&demo).await?;
    let service = Service::new(root.clone(), root.join("config"))?;
    let opened = service.dispatch(json!({"op":"open","path":demo})).await?;
    let sid = opened["sessionId"].as_str().unwrap().to_string();
    let query = |id: &str| json!({"op":"query","sessionId":sid,"requestId":id,"query":"MATCH (n:Person) RETURN n LIMIT 5"});

    let mut first = Box::pin(service.dispatch(query("first")));
    // One poll registers the query and leaves it waiting on the engine.
    assert!(tokio::time::timeout(std::time::Duration::ZERO, &mut first)
        .await
        .is_err());
    let busy = service.dispatch(query("second")).await.unwrap_err();
    assert!(busy.to_string().contains("Cancel the running query"));

    drop(first);
    let res = service.dispatch(query("third")).await?;
    assert_eq!(res["rows"].as_array().unwrap().len(), 5);
    Ok(())
}

/// Vectors are tens of KB each as JSON and nothing in the graph uses them, so graph nodes and
/// path values carry a short note instead; a column the query returns keeps its values.
#[tokio::test]
async fn query_results_summarise_vector_properties() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let demo = root.join("demo");
    fixture::generate(&demo).await?;
    let service = Service::new(root.clone(), root.join("config"))?;
    let opened = service.dispatch(json!({"op":"open","path":demo})).await?;
    let sid = opened["sessionId"].as_str().unwrap().to_string();
    let run = |id: &str, query: &str| {
        service.dispatch(json!({"op":"query","sessionId":sid,"requestId":id,"query":query}))
    };

    let res = run("nodes", "MATCH (n:Person) RETURN n LIMIT 2").await?;
    let node = &res["graph"]["nodes"][0]["properties"];
    assert_eq!(node["embedding"], "vector · 16 floats");
    assert!(node["name"].is_string(), "other properties stay");

    let res = run(
        "paths",
        "MATCH path = (a:Person)-[]-(b) RETURN path LIMIT 2",
    )
    .await?;
    assert_eq!(
        res["rows"][0]["path"]["nodes"][0]["properties"]["embedding"],
        "vector · 16 floats"
    );

    let res = run("named", "MATCH (n:Person) RETURN n.embedding AS e LIMIT 1").await?;
    assert_eq!(res["rows"][0]["e"].as_array().map(Vec::len), Some(16));
    Ok(())
}
