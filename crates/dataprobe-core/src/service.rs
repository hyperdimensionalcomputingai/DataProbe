//! Session lifecycle and durable appearance settings are identical in both hosts.
use crate::{expand, inspection, model::*, query, source};
use anyhow::{bail, ensure, Context, Result};
use fs2::FileExt;
use lance_csr::CypherEngine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{Mutex, Notify, OnceCell},
};

struct Session {
    source: Source,
    /// The engine for `source.session_id`, built once in the background when a graph opens.
    engine: (String, Arc<OnceCell<Arc<CypherEngine>>>),
    result: Option<QueryResult>,
    validation: Option<(String, Mapping, crate::discovery::AcceptedReview)>,
    review_ready: bool,
    /// The embedding viewer's space: in memory only, dropped with the session.
    embedding: Option<Arc<crate::embedding::Space>>,
}

impl Session {
    fn engine(&mut self) -> (Source, Arc<OnceCell<Arc<CypherEngine>>>) {
        if self.engine.0 != self.source.session_id {
            self.engine = (self.source.session_id.clone(), Default::default());
        }
        (self.source.clone(), self.engine.1.clone())
    }
}

/// Queries run on their own runtime so CPU-bound execution never starves the host's requests,
/// including the Cancel that stops it. Static, so it is never dropped inside an async context.
fn query_runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .thread_name("probe-query")
            .enable_all()
            .build()
            .expect("query runtime")
    })
}

/// Waits for an engine being built in the background instead of starting a second one.
async fn ready(source: &Source, cell: &OnceCell<Arc<CypherEngine>>) -> Result<Arc<CypherEngine>> {
    let build = || async { anyhow::Ok(Arc::new(query::engine(source).await?)) };
    Ok(cell.get_or_try_init(build).await?.clone())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PortableProject {
    format: String,
    version: u32,
    name: String,
    source_path: String,
    workspace: Value,
}
pub struct Service {
    pub root: PathBuf,
    pub config: PathBuf,
    session: Mutex<Option<Session>>,
    active: std::sync::Mutex<HashMap<String, Arc<Notify>>>,
    /// Tracks the active `embedding-find` request ID so a new search replaces the previous one.
    find_slot: std::sync::Mutex<Option<String>>,
    /// The world basemap this host ships, if this build has one.
    bundled_map: std::sync::RwLock<Option<PathBuf>>,
    /// Held while the interaction demo is refreshed, so opening it never reads a half-written one.
    demo: Mutex<()>,
}

/// A request registered in `active`, removed when dropped. A request abandoned mid-run, as when
/// its HTTP client disconnects, so frees the query slot and stops its task rather than leaving the
/// slot taken until restart.
struct Running<'a> {
    active: &'a std::sync::Mutex<HashMap<String, Arc<Notify>>>,
    id: String,
    task: Option<tokio::task::AbortHandle>,
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.active.lock().unwrap().remove(&self.id);
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

impl Service {
    /// The root is the only filesystem scope exposed to a browser host.
    pub fn new(root: PathBuf, config: PathBuf) -> Result<Self> {
        ensure!(
            root.is_dir(),
            "Configured data root does not exist. Run just start or choose an existing PROBE_ROOT."
        );
        std::fs::create_dir_all(&config)?;
        Ok(Self {
            root: root.canonicalize()?,
            config,
            session: Mutex::new(None),
            active: std::sync::Mutex::new(HashMap::new()),
            find_slot: std::sync::Mutex::new(None),
            bundled_map: std::sync::RwLock::new(None),
            demo: Mutex::new(()),
        })
    }

    /// The host names the world map it ships; the chosen file, if any, still wins.
    pub fn set_bundled_map(&self, path: Option<PathBuf>) {
        *self.bundled_map.write().unwrap() = path;
    }

    fn map_choice(&self) -> Result<crate::basemap::MapChoice> {
        let path = self.config.join("map-file.json");
        Ok(if path.exists() {
            serde_json::from_slice(&std::fs::read(path)?)?
        } else {
            Default::default()
        })
    }

    /// The bundled or chosen basemap, as Settings and the Map layout see it.
    pub fn map_file(&self) -> Result<crate::basemap::MapFile> {
        Ok(match self.map_choice()?.path {
            Some(path) => crate::basemap::describe(Some(&path), false),
            None => crate::basemap::describe(self.bundled_map.read().unwrap().as_deref(), true),
        })
    }

    /// The one file a host may serve map byte ranges from.
    pub fn map_path(&self) -> Result<PathBuf> {
        let path = match self.map_choice()?.path {
            Some(path) => path,
            None => self
                .bundled_map
                .read()
                .unwrap()
                .clone()
                .context("This build has no bundled world map")?,
        };
        crate::basemap::check_pmtiles(&path)
    }

    /// Dispatch typed operations; every source-specific request carries its session ID.
    pub async fn dispatch(&self, request: Value) -> Result<Value> {
        let result = self.handle(request).await;
        self.warm().await;
        result
    }

    /// Warm the pinned engine and its in-memory CSR off the async runtime, without a query deadline.
    async fn warm(&self) {
        let mut guard = self.session.lock().await;
        let Some(session) = guard
            .as_mut()
            .filter(|s| s.source.mapping.is_some() && s.review_ready)
        else {
            return;
        };
        if session.engine.0 == session.source.session_id {
            return;
        }
        let (source, cell) = session.engine();
        drop(guard);
        let runtime = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            if let Err(error) = runtime.block_on(ready(&source, &cell)) {
                eprintln!("Graph engine warm-up failed: {error:#}");
            }
        });
    }

    async fn handle(&self, request: Value) -> Result<Value> {
        let op = request["op"].as_str().context("Missing operation")?;
        if op == "project-create" {
            self.cancel_all().await;
        }
        match op {
            "review-status"
            | "review-discover"
            | "review-prepare"
            | "review-validate"
            | "relationship-records" => self.review_operation(op, &request).await,
            "review-accept" => {
                self.cancel_all().await;
                let mut guard = self.session.lock().await;
                let session = guard.as_mut().context("Open a source first")?;
                ensure!(
                    request["sessionId"].as_str() == Some(&session.source.session_id),
                    "Source session changed"
                );
                let (id, mapping, receipt) = session
                    .validation
                    .as_ref()
                    .context("Validate the mapping before opening the graph")?;
                ensure!(
                    request["validationId"].as_str() == Some(id),
                    "Mapping validation changed"
                );
                ensure!(
                    receipt.warnings.is_empty() || request["acknowledgeWarnings"] == true,
                    "Review and acknowledge the incomplete relationship warnings before opening"
                );
                let tables = source::describe(std::path::Path::new(&session.source.path))
                    .await?
                    .0;
                ensure!(
                    crate::discovery::inventory(&tables).await? == receipt.inventory,
                    "Source tables changed; refresh and validate again"
                );
                let mut workspace = session.source.workspace.clone();
                workspace.mapping = Some(mapping.clone());
                workspace.review = Some(receipt.clone());
                let mut candidate = session.source.clone();
                candidate.mapping = workspace.mapping.clone();
                crate::visual::validate_source(&workspace, &candidate)
                    .context("This mapping would invalidate virtual properties. Update or remove them before changing their node types")?;
                let workspace = self.save_workspace(
                    &session.source,
                    &workspace,
                    session.source.workspace.revision,
                )?;
                session.source.mapping = workspace.mapping.clone();
                session.source.workspace = workspace;
                session.source.session_id = uuid::Uuid::new_v4().to_string();
                session.source.diagnostic = None;
                session.validation = None;
                session.review_ready = true;
                session.result = None;
                Ok(json!(session.source))
            }
            "neighbor-compile" | "visual-compile" => {
                let guard = self.session.lock().await;
                let source = &guard.as_ref().context("Open a source first")?.source;
                ensure!(
                    request["sessionId"].as_str() == Some(&source.session_id),
                    "Source session changed"
                );
                crate::visual::compile(source, &request)
            }
            "source-readiness" => {
                if let Some(path) = request["path"].as_str() {
                    return inspection::readiness(&self.root, &self.config, path).await;
                }
                // Release the session before the key and endpoint scans so other requests keep running.
                let source = {
                    let guard = self.session.lock().await;
                    let session = guard.as_ref().context("Open a source first")?;
                    ensure!(
                        request["sessionId"].as_str() == Some(&session.source.session_id),
                        "Source session changed"
                    );
                    session.source.clone()
                };
                inspection::inspect(&source).await
            }
            "projects" => {
                let directory = self.config.join("projects");
                let mut projects = vec![];
                if directory.exists() {
                    for entry in std::fs::read_dir(directory)? {
                        let path = entry?.path();
                        if path.extension().is_some_and(|ext| ext == "json") {
                            // One unreadable file must not hide every other project.
                            match source::read_json::<Project>(&path) {
                                Ok(project) => projects.push(json!(project.info)),
                                Err(error) => eprintln!(
                                    "Skipped unreadable project {}: {error:#}",
                                    path.display()
                                ),
                            }
                        }
                    }
                }
                projects.sort_by_key(|project| {
                    project["name"].as_str().unwrap_or_default().to_lowercase()
                });
                Ok(json!(projects))
            }
            "project-export" => {
                let project: Project = source::read_json(&self.project_path(&request)?)?;
                validate_preferences(&project.workspace)?;
                let mut workspace = serde_json::to_value(&project.workspace)?;
                workspace.as_object_mut().unwrap().remove("revision");
                Ok(
                    json!({"format":"dataprobe-project","version":1,"name":project.info.name,"sourcePath":project.info.path,"workspace":workspace}),
                )
            }
            "project-import" => {
                let document = request
                    .get("document")
                    .context("Missing project document")?;
                ensure!(
                    serde_json::to_vec(document)?.len() <= 1_048_576,
                    "Project document exceeds 1 MiB"
                );
                let export: PortableProject = serde_json::from_value(document.clone())?;
                ensure!(
                    export.format == "dataprobe-project" && export.version == 1,
                    "Unsupported project export format or version"
                );
                let name_value = request
                    .get("name")
                    .cloned()
                    .unwrap_or_else(|| json!(export.name));
                let name = project_name(&json!({"name":name_value}))?;
                let source_path = request
                    .get("sourcePath")
                    .and_then(Value::as_str)
                    .unwrap_or(&export.source_path);
                ensure!(
                    export.workspace.as_object().is_some(),
                    "Project workspace must be an object"
                );
                ensure!(
                    export
                        .workspace
                        .as_object()
                        .unwrap()
                        .keys()
                        .all(|key| matches!(
                            key.as_str(),
                            "mapping"
                                | "appearance"
                                | "settings"
                                | "query"
                                | "queryParameters"
                                | "sqlQuery"
                                | "sqlQueryParameters"
                                | "savedQueries"
                                | "layouts"
                                | "workbench"
                                | "visual"
                                | "review"
                        )),
                    "Unknown project setting"
                );
                let mut workspace_value = export.workspace;
                workspace_value
                    .as_object_mut()
                    .unwrap()
                    .insert("revision".into(), json!(0));
                let mut workspace: Workspace = serde_json::from_value(workspace_value)?;
                if let Some(review) = &mut workspace.review {
                    // Imported choices travel; validation belongs to the destination's data.
                    review.inventory.clear();
                    review.checks.clear();
                    review.warnings.clear();
                }
                if workspace.settings.is_none() {
                    workspace.settings = Some(self.settings()?);
                }
                validate_preferences(&workspace)?;
                let mut opened = source::open_with_workspace(
                    &self.root,
                    &PathBuf::from(source_path),
                    &self.config,
                    Some(workspace.clone()),
                )
                .await?;
                if workspace.mapping.is_some() {
                    ensure!(
                        opened.mapping.is_some(),
                        "Imported mapping is incompatible with the selected source: {}",
                        opened.diagnostic.unwrap_or_default()
                    );
                }
                validate_appearance_for_source(&workspace, &opened)?;
                crate::visual::validate_source(&workspace, &opened)?;
                let info = ProjectInfo {
                    id: uuid::Uuid::new_v4().to_string(),
                    name,
                    path: opened.path.clone(),
                };
                let path = self
                    .config
                    .join("projects")
                    .join(format!("{}.json", info.id));
                std::fs::create_dir_all(self.config.join("projects"))?;
                write_json(
                    &path,
                    &Project {
                        info: info.clone(),
                        workspace,
                    },
                )?;
                opened.project = Some(info);
                self.cancel_all().await;
                *self.session.lock().await = Some(Session {
                    source: opened.clone(),
                    engine: Default::default(),
                    result: None,
                    validation: None,
                    review_ready: false,
                    embedding: None,
                });
                Ok(json!(opened))
            }
            "project-open" => {
                let path = self.project_path(&request)?;
                let mut project: Project = source::read_json(&path)
                    .context("Project is unavailable; refresh the project list")?;
                if self
                    .refresh_before_open(Path::new(&project.info.path))
                    .await
                {
                    project = source::read_json(&path)?;
                }
                validate_preferences(&project.workspace)?;
                let mut opened = source::open_with_workspace(
                    &self.root,
                    &PathBuf::from(&project.info.path),
                    &self.config,
                    Some(project.workspace),
                )
                .await?;
                if let Err(error) = crate::visual::validate_source(&opened.workspace, &opened) {
                    opened.diagnostic = Some(format!(
                        "Update the saved virtual properties or mapping: {error}"
                    ));
                }
                opened.project = Some(project.info);
                self.cancel_all().await;
                *self.session.lock().await = Some(Session {
                    source: opened.clone(),
                    engine: Default::default(),
                    result: None,
                    validation: None,
                    review_ready: false,
                    embedding: None,
                });
                Ok(json!(opened))
            }
            "project-rename" | "project-delete" => {
                let path = self.project_path(&request)?;
                let _lock = lock_file(&path)?;
                let mut project: Project = source::read_json(&path)
                    .context("Project is unavailable; refresh the project list")?;
                if op == "project-rename" {
                    project.info.name = project_name(&request)?;
                    write_json(&path, &project)?;
                    drop(_lock);
                    let mut guard = self.session.lock().await;
                    if let Some(session) = guard.as_mut() {
                        if session
                            .source
                            .project
                            .as_ref()
                            .is_some_and(|p| p.id == project.info.id)
                        {
                            session.source.project = Some(project.info.clone());
                        }
                    }
                    Ok(json!(project.info))
                } else {
                    std::fs::remove_file(&path)?;
                    drop(_lock);
                    let mut guard = self.session.lock().await;
                    if guard.as_ref().is_some_and(|s| {
                        s.source
                            .project
                            .as_ref()
                            .is_some_and(|p| p.id == project.info.id)
                    }) {
                        self.cancel_all().await;
                        *guard = None;
                    }
                    Ok(Value::Null)
                }
            }
            "graph-styles" => {
                let mut styles = vec![serde_json::from_str::<GraphStyle>(include_str!(
                    "hdc-style.json"
                ))?];
                let path = self.config.join("graph-styles.json");
                if path.is_file() {
                    styles.extend(source::read_json::<Vec<GraphStyle>>(&path)?);
                }
                Ok(json!(styles))
            }
            "graph-style-save" => {
                let mut style: GraphStyle = serde_json::from_value(request["style"].clone())?;
                ensure!(style.version == 1, "Unsupported graph style version");
                uuid::Uuid::parse_str(&style.id)?;
                style.name = style.name.trim().into();
                ensure!(
                    !style.name.is_empty()
                        && style.name.chars().count() <= 80
                        && !style.name.chars().any(char::is_control)
                        && style.name.to_lowercase() != "hdc labs",
                    "Use a style name of 1–80 characters; HDC Labs is built in"
                );
                ensure!(
                    !style.palette.is_empty()
                        && style.palette.len() <= 32
                        && style.appearance.len() <= 256,
                    "Graph style exceeds supported limits"
                );
                for color in &style.palette {
                    validate_color(color)?;
                }
                for (label, appearance) in &style.appearance {
                    ensure!(
                        !label.is_empty()
                            && label.len() <= 80
                            && label.chars().enumerate().all(|(i, c)| c == '_'
                                || c.is_ascii_alphabetic()
                                || (i > 0 && c.is_ascii_digit())),
                        "Invalid style node type"
                    );
                    validate_appearance(appearance)?;
                }
                ensure!(
                    serde_json::to_vec(&style)?.len() <= 1_048_576,
                    "Graph style exceeds 1 MiB"
                );
                let path = self.config.join("graph-styles.json");
                let _lock = lock_file(&path)?;
                let mut styles = if path.is_file() {
                    source::read_json::<Vec<GraphStyle>>(&path)?
                } else {
                    vec![]
                };
                ensure!(
                    styles.len() < 100,
                    "At most 100 saved graph styles are supported"
                );
                ensure!(
                    !styles
                        .iter()
                        .any(|s| s.id == style.id
                            || s.name.to_lowercase() == style.name.to_lowercase()),
                    "Style already exists; choose a new name to save a copy"
                );
                styles.push(style.clone());
                write_json(&path, &styles)?;
                Ok(json!(style))
            }
            "map-file" => {
                // A path chooses that file; null returns to the bundled map; no path key only reads.
                if let Some(path) = request.get("path") {
                    let choice = match path {
                        Value::Null => crate::basemap::MapChoice::default(),
                        Value::String(path) => crate::basemap::MapChoice {
                            path: Some(crate::basemap::check_pmtiles(&PathBuf::from(path))?),
                        },
                        _ => bail!("The map file path must be text"),
                    };
                    write_json(&self.config.join("map-file.json"), &choice)?;
                }
                Ok(json!(self.map_file()?))
            }
            "settings" => {
                if let Some(value) = request.get("settings") {
                    let settings: Settings = serde_json::from_value(value.clone())?;
                    validate_settings(&settings)?;
                    write_json(&self.config.join("settings.json"), &settings)?;
                }
                Ok(json!(self.settings()?))
            }
            "sources" => {
                let mut entries = vec![];
                if source::has_tables(&self.root) {
                    entries.push(json!({"name":self.root.file_name().unwrap_or_default().to_string_lossy(),"path":self.root}));
                }
                let demo = self.config.join("demo");
                if std::env::var_os("PROBE_ROOT").is_none()
                    && self.config.canonicalize()?.starts_with(&self.root)
                {
                    if let Err(error) = crate::fixture::generate(&demo).await {
                        eprintln!("DataProbe demo is unavailable: {error:#}");
                    } else if let Ok(path) = source::contained(&self.root, &demo) {
                        entries.push(json!({"name":"demo","path":path}));
                    }
                }
                let interaction = self.config.join("interaction-demo");
                if std::env::var_os("PROBE_ROOT").is_none()
                    && self.config.canonicalize()?.starts_with(&self.root)
                {
                    self.refresh_interaction_demo().await?;
                    entries.push(json!({"name":"Interaction demo · people and vehicles","path":interaction.canonicalize()?}));
                }
                for e in std::fs::read_dir(&self.root)? {
                    let e = e?;
                    if e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('.') {
                        if let Ok(path) = source::contained(&self.root, &e.path()) {
                            if !source::has_tables(&path) {
                                continue;
                            }
                            entries
                                .push(json!({"name":e.file_name().to_string_lossy(),"path":path}));
                        }
                    }
                }
                Ok(json!({"root":self.root,"sources":entries}))
            }
            "open" => {
                self.cancel_all().await;
                let path = request["path"].as_str().context("Missing source path")?;
                self.refresh_before_open(Path::new(path)).await;
                let opened = source::open(&self.root, &PathBuf::from(path), &self.config).await?;
                *self.session.lock().await = Some(Session {
                    source: opened.clone(),
                    engine: Default::default(),
                    result: None,
                    validation: None,
                    review_ready: false,
                    embedding: None,
                });
                Ok(json!(opened))
            }
            "cancel" => {
                let id = request["requestId"]
                    .as_str()
                    .context("Missing request ID")?;
                let active = self.active.lock().unwrap();
                if let Some(notify) = active.get(id) {
                    notify.notify_one();
                    return Ok(json!({"cancelled":true}));
                }
                Ok(json!({"cancelled":false}))
            }
            "close" => {
                self.cancel_all().await;
                *self.session.lock().await = None;
                Ok(Value::Null)
            }
            "query" => self.run_query(&request).await,
            "path" => self.run_path(&request).await,
            "embedding-open" => self.open_embedding(&request).await,
            "embedding-nearest" | "embedding-groups" | "embedding-suggest" | "embedding-find" => {
                let space = {
                    let guard = self.session.lock().await;
                    let session = guard.as_ref().context("Open a source first")?;
                    ensure!(
                        request["sessionId"].as_str() == Some(&session.source.session_id),
                        "Source session changed; reopen this view"
                    );
                    session
                        .embedding
                        .clone()
                        .filter(|s| {
                            request["table"].as_str() == Some(&s.table)
                                && request["column"].as_str() == Some(&s.column)
                        })
                        .context("This embedding view was closed; open it again")?
                };
                match op {
                    "embedding-nearest" => {
                        let k = request["k"].as_u64().unwrap_or(10) as usize;
                        if let Some(row) = request["i"].as_u64() {
                            space.nearest(row as usize, k)
                        } else if let Some(offset) = request["row"].as_u64() {
                            space.nearest_row(offset, k).await
                        } else {
                            Err(anyhow::anyhow!("Missing row"))
                        }
                    }
                    "embedding-groups" => {
                        let column = request["colourBy"].as_str().context("Missing column")?;
                        space.groups(column).await
                    }
                    "embedding-suggest" => {
                        let column = request["field"].as_str().context("Missing column")?;
                        let text = request["text"].as_str().unwrap_or("");
                        space.suggest(column, text).await
                    }
                    "embedding-find" => self.find_embedding(space, &request).await,
                    _ => unreachable!(),
                }
            }
            // The session lock is released while the engine reads, so other requests proceed.
            "sample" | "inspect" => {
                let (source, cell) = {
                    let mut guard = self.session.lock().await;
                    let session = guard.as_mut().context("Open a source first")?;
                    ensure!(
                        request["sessionId"].as_str() == Some(&session.source.session_id),
                        "Source session changed; reopen this view"
                    );
                    session.engine()
                };
                let engine = ready(&source, &cell).await?;
                if op == "sample" {
                    let seed = request["seed"].as_u64().unwrap_or(0) as usize;
                    let limit = self.source_settings(&source)?.node_limit;
                    Ok(json!(query::sample(&engine, &source, seed, limit).await?))
                } else {
                    let id = request["id"].as_str().context("Missing entity ID")?;
                    // Read from the pinned source; renderer-held records are never trusted.
                    Ok(json!(query::inspect(&engine, &source, id).await?))
                }
            }
            _ => {
                let mut guard = self.session.lock().await;
                let session = guard.as_mut().context("Open a source first")?;
                ensure!(
                    request["sessionId"].as_str() == Some(&session.source.session_id),
                    "Source session changed; reopen this view"
                );
                match op {
                    "project-create" => {
                        let mut workspace = session.source.workspace.clone();
                        workspace.revision = 0;
                        workspace.mapping = session.source.mapping.clone();
                        workspace.settings =
                            Some(serde_json::from_value(request["settings"].clone())?);
                        workspace.query =
                            Some(request["query"].as_str().context("Missing query")?.into());
                        if let Some(value) = request.get("queryParameters") {
                            workspace.query_parameters = serde_json::from_value(value.clone())?;
                        }
                        if let Some(value) = request.get("sqlQuery") {
                            workspace.sql_query =
                                Some(value.as_str().context("SQL query must be text")?.into());
                        }
                        if let Some(value) = request.get("sqlQueryParameters") {
                            workspace.sql_query_parameters = serde_json::from_value(value.clone())?;
                        }
                        if let Some(value) = request.get("savedQueries") {
                            workspace.saved_queries = serde_json::from_value(value.clone())?;
                        }
                        if let Some(value) = request.get("visual") {
                            workspace.visual = Some(value.clone());
                        }
                        if let Some(workbench) = request.get("workbench") {
                            workspace.workbench = Some(workbench.clone());
                        }
                        workspace.layouts = serde_json::from_value(request["layouts"].clone())?;
                        validate_preferences(&workspace)?;
                        crate::visual::validate_source(&workspace, &session.source)?;
                        let info = ProjectInfo {
                            id: uuid::Uuid::new_v4().to_string(),
                            name: project_name(&request)?,
                            path: session.source.path.clone(),
                        };
                        std::fs::create_dir_all(self.config.join("projects"))?;
                        write_json(
                            &self
                                .config
                                .join("projects")
                                .join(format!("{}.json", info.id)),
                            &Project {
                                info: info.clone(),
                                workspace: workspace.clone(),
                            },
                        )?;
                        session.source.workspace = workspace;
                        session.source.project = Some(info);
                        session.source.session_id = uuid::Uuid::new_v4().to_string();
                        // Same tables and mapping, so the built graph engine carries over.
                        session.engine.0 = session.source.session_id.clone();
                        // Naming the current workspace does not replace its retained result.
                        Ok(json!(session.source))
                    }
                    "preferences" => {
                        ensure!(session.source.project.is_some(), "Open a project first");
                        let mut workspace = session.source.workspace.clone();
                        if let Some(settings) = request.get("settings") {
                            workspace.settings = Some(serde_json::from_value(settings.clone())?);
                        }
                        if let Some(query) = request.get("query") {
                            workspace.query =
                                Some(query.as_str().context("Query must be text")?.into());
                        }
                        if let Some(appearance) = request.get("appearance") {
                            workspace.appearance = serde_json::from_value(appearance.clone())?;
                            validate_appearance_for_source(&workspace, &session.source)?;
                        }
                        if let Some(value) = request.get("visual") {
                            workspace.visual = Some(value.clone());
                        }
                        if let Some(workbench) = request.get("workbench") {
                            workspace.workbench = Some(workbench.clone());
                        }
                        if let Some(layouts) = request.get("layouts") {
                            workspace.layouts = serde_json::from_value(layouts.clone())?;
                        }
                        if let Some(parameters) = request.get("queryParameters") {
                            workspace.query_parameters =
                                serde_json::from_value(parameters.clone())?;
                        }
                        if let Some(sql_query) = request.get("sqlQuery") {
                            workspace.sql_query =
                                Some(sql_query.as_str().context("SQL query must be text")?.into());
                        }
                        if let Some(sql_parameters) = request.get("sqlQueryParameters") {
                            workspace.sql_query_parameters =
                                serde_json::from_value(sql_parameters.clone())?;
                        }
                        if let Some(saved_queries) = request.get("savedQueries") {
                            workspace.saved_queries =
                                serde_json::from_value(saved_queries.clone())?;
                        }
                        validate_preferences(&workspace)?;
                        crate::visual::validate_source(&workspace, &session.source)?;
                        session.source.workspace = self.save_workspace(
                            &session.source,
                            &workspace,
                            request["revision"]
                                .as_u64()
                                .context("Missing workspace revision")?,
                        )?;
                        Ok(json!(session.source.workspace))
                    }
                    "expansion-compile" => {
                        let pattern: ExpansionPattern =
                            serde_json::from_value(request["pattern"].clone())?;
                        Ok(json!(expand::compile(&session.source, pattern)?))
                    }
                    "appearance" => {
                        let label = request["label"].as_str().context("Missing node type")?;
                        let mapping = session
                            .source
                            .mapping
                            .as_ref()
                            .context("No graph mapping")?;
                        let node = mapping
                            .nodes
                            .iter()
                            .find(|n| n.label == label)
                            .context("Unknown node type")?;
                        let mut workspace = session.source.workspace.clone();
                        if request["appearance"].is_null() {
                            workspace.appearance.remove(label);
                        } else {
                            let style: Appearance =
                                serde_json::from_value(request["appearance"].clone())?;
                            validate_appearance(&style)?;
                            if let Some(display) = &style.display {
                                ensure!(
                                    session
                                        .source
                                        .tables
                                        .iter()
                                        .find(|t| t.name == node.table)
                                        .unwrap()
                                        .fields
                                        .iter()
                                        .any(|f| &f.name == display),
                                    "Unknown display property"
                                );
                            }
                            validate_coordinates(
                                &style,
                                session.source.tables.iter().find(|t| t.name == node.table),
                            )?;
                            workspace.appearance.insert(label.into(), style);
                        }
                        let expected = request["revision"]
                            .as_u64()
                            .context("Missing workspace revision")?;
                        session.source.workspace =
                            self.save_workspace(&session.source, &workspace, expected)?;
                        Ok(json!(session.source.workspace))
                    }
                    "page" => {
                        let result = session.result.as_ref().context("Run a query first")?;
                        ensure!(
                            request["requestId"].as_str() == Some(&result.request_id),
                            "Query results changed"
                        );
                        let offset = request["offset"].as_u64().unwrap_or(0) as usize;
                        // Search, conditions and sort apply to every retained row before paging.
                        let records: crate::values::RowQuery = match request.get("records") {
                            Some(records) if !records.is_null() => {
                                serde_json::from_value(records.clone())
                                    .context("Invalid row search, conditions or sort")?
                            }
                            _ => Default::default(),
                        };
                        let columns: Vec<&str> =
                            result.fields.iter().map(|f| f.name.as_str()).collect();
                        let matched = crate::values::select_rows(&result.rows, &columns, &records)?;
                        let page: Vec<usize> =
                            matched.iter().skip(offset).take(100).copied().collect();
                        Ok(json!({
                            "rows": page.iter().map(|&i| &result.rows[i]).collect::<Vec<_>>(),
                            "rowNumbers": page.iter().map(|&i| i + 1).collect::<Vec<_>>(),
                            "totalRows": result.total_rows,
                            "matchedRows": matched.len(),
                        }))
                    }
                    _ => bail!("Unknown operation: {op}"),
                }
            }
        }
    }

    /// Register a cancellable request. `exclusive` holds the single query slot, refused with that
    /// message while any other request runs.
    fn start(&self, id: &str, exclusive: Option<&str>) -> Result<(Running<'_>, Arc<Notify>)> {
        let notify = Arc::new(Notify::new());
        let mut active = self.active.lock().unwrap();
        if let Some(message) = exclusive {
            ensure!(active.is_empty(), "{message}");
        }
        active.insert(id.to_string(), notify.clone());
        let running = Running {
            active: &self.active,
            id: id.to_string(),
            task: None,
        };
        Ok((running, notify))
    }

    async fn cancel_all(&self) {
        for notify in self.active.lock().unwrap().values() {
            notify.notify_one();
        }
    }

    async fn run_query(&self, request: &Value) -> Result<Value> {
        let (source, cell) = {
            let mut guard = self.session.lock().await;
            let s = guard.as_mut().context("Open a source first")?;
            ensure!(
                request["sessionId"].as_str() == Some(&s.source.session_id),
                "Source session changed"
            );
            s.engine()
        };
        let id = request["requestId"]
            .as_str()
            .context("Missing request ID")?
            .to_string();
        let mut prepared = request.clone();
        if let Some(id) = request["savedQueryId"].as_str() {
            crate::visual::prepare_saved(&source, id, &mut prepared)?;
        }
        let request = &prepared;
        let language: QueryLanguage = request
            .get("language")
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()
            .context("Unknown query language")?
            .unwrap_or_default();
        let query = request["query"]
            .as_str()
            .context("Missing query")?
            .to_string();
        ensure!(query.len() <= 16_384, "Query exceeds 16 KiB");
        let preview = match request.get("purpose").and_then(Value::as_str) {
            None | Some("query") => false,
            Some("preview") => true,
            _ => bail!("Unknown query purpose"),
        };
        let parameters: std::collections::BTreeMap<String, QueryParameter> = request
            .get("parameters")
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()?
            .unwrap_or_default();
        query::typed_parameters(&parameters)?;
        let node_limit = self.source_settings(&source)?.node_limit;
        let (mut running, notify) = self.start(
            &id,
            Some("Cancel the running query before starting another"),
        )?;
        // The session's engine and its in-memory CSR are reused, so only the first query waits for them.
        // A task turns an engine panic into an error, so the query slot below is always freed.
        let input = QueryInput {
            source: source.clone(),
            query,
            request_id: id.clone(),
            node_limit,
            parameters,
        };
        let task = query_runtime().spawn(async move {
            let engine = ready(&input.source, &cell).await?;
            match language {
                QueryLanguage::Cypher => query::run(input, &engine).await,
                QueryLanguage::Sql => query::run_sql(input, &engine).await,
            }
        });
        let abort = task.abort_handle();
        running.task = Some(abort.clone());
        // No deadline: a query runs until it finishes or the user cancels, which drops its stream.
        let result = tokio::select! {
            _ = notify.notified() => {
                abort.abort();
                Err(anyhow::anyhow!("Query cancelled"))
            }
            result = task => result.unwrap_or_else(|e| Err(anyhow::anyhow!("Query engine failed: {e}"))),
        };
        drop(running);
        let result = result?;
        let mut guard = self.session.lock().await;
        let s = guard
            .as_mut()
            .context("Source closed while query was running")?;
        ensure!(
            s.source.session_id == source.session_id,
            "Source changed while query was running"
        );
        let mut first = result.clone();
        first.rows.truncate(100);
        if !preview {
            s.result = Some(result);
        }
        Ok(json!(first))
    }

    /// Find path between two nodes. It holds the single query slot, so Cancel and the one-active-query
    /// rule apply as for Cypher queries; the result is not kept as the session's query result.
    async fn run_path(&self, request: &Value) -> Result<Value> {
        let (source, cell) = {
            let mut guard = self.session.lock().await;
            let s = guard.as_mut().context("Open a source first")?;
            ensure!(
                request["sessionId"].as_str() == Some(&s.source.session_id),
                "Source session changed"
            );
            s.engine()
        };
        let id = request["requestId"]
            .as_str()
            .context("Missing request ID")?
            .to_string();
        let path: PathRequest = serde_json::from_value(request["path"].clone())?;
        let (mut running, notify) = self.start(
            &id,
            Some("Cancel the running query before starting another"),
        )?;
        let task = query_runtime().spawn(async move {
            let engine = ready(&source, &cell).await?;
            query::find_paths(&engine, &source, &path).await
        });
        let abort = task.abort_handle();
        running.task = Some(abort.clone());
        let result = tokio::select! {
            _ = notify.notified() => {
                abort.abort();
                Err(anyhow::anyhow!("Query cancelled"))
            }
            result = task => result.unwrap_or_else(|e| Err(anyhow::anyhow!("Query engine failed: {e}"))),
        };
        drop(running);
        Ok(json!(result?))
    }

    /// Reads and projects one embedding column, replacing the session's previous space. Cancellable
    /// through `cancel` with its request ID; the space is never written anywhere.
    async fn open_embedding(&self, request: &Value) -> Result<Value> {
        let source = {
            let mut guard = self.session.lock().await;
            let session = guard.as_mut().context("Open a source first")?;
            ensure!(
                request["sessionId"].as_str() == Some(&session.source.session_id),
                "Source session changed; reopen this view"
            );
            session.embedding = None; // free the old space before reading the next
            session.source.clone()
        };
        let id = request["requestId"]
            .as_str()
            .context("Missing request ID")?
            .to_string();
        let table = request["table"]
            .as_str()
            .context("Missing table")?
            .to_string();
        let column = request["column"]
            .as_str()
            .context("Missing column")?
            .to_string();
        let budget = self.source_settings(&source)?.embedding_budget_mib;
        let (mut running, notify) = self.start(&id, None)?;
        let reading = source.clone();
        // shortcut: Cancel drops the read at its next await; a projection already running finishes first.
        let task = query_runtime()
            .spawn(async move { crate::embedding::open(&reading, &table, &column, budget).await });
        let abort = task.abort_handle();
        running.task = Some(abort.clone());
        let result = tokio::select! {
            _ = notify.notified() => {
                abort.abort();
                Err(anyhow::anyhow!("Embedding view cancelled"))
            }
            result = task => result.unwrap_or_else(|e| Err(anyhow::anyhow!("Embedding projection failed: {e}"))),
        };
        drop(running);
        let space = Arc::new(result?);
        let summary = space.summary();
        let mut guard = self.session.lock().await;
        let session = guard
            .as_mut()
            .context("Source closed while the embeddings were read")?;
        ensure!(
            session.source.session_id == source.session_id,
            "Source changed while the embeddings were read"
        );
        session.embedding = Some(space);
        Ok(summary)
    }

    /// Runs a whole-table `embedding-find` scan, replacing any earlier in-flight find request.
    async fn find_embedding(
        &self,
        space: Arc<crate::embedding::Space>,
        request: &Value,
    ) -> Result<Value> {
        let conditions: Vec<crate::values::RowCondition> = match request.get("conditions") {
            Some(v) if !v.is_null() => serde_json::from_value(v.clone())?,
            _ => vec![],
        };
        let id = request["requestId"]
            .as_str()
            .context("Missing request ID")?
            .to_string();
        // Cancel any previous in-flight find request so a newer search replaces it cleanly.
        {
            let prev = self.find_slot.lock().unwrap().replace(id.clone());
            if let Some(prev_id) = prev {
                if prev_id != id {
                    if let Some(notify) = self.active.lock().unwrap().get(&prev_id) {
                        notify.notify_one();
                    }
                }
            }
        }
        let (mut running, notify) = self.start(&id, None)?;
        let task = query_runtime().spawn(async move { space.find(&conditions).await });
        let abort = task.abort_handle();
        running.task = Some(abort.clone());
        let result = tokio::select! {
            _ = notify.notified() => {
                abort.abort();
                Err(anyhow::anyhow!("Embedding search cancelled"))
            }
            result = task => result.unwrap_or_else(|e| Err(anyhow::anyhow!("Embedding search failed: {e}"))),
        };
        drop(running);
        let mut slot = self.find_slot.lock().unwrap();
        if slot.as_deref() == Some(id.as_str()) {
            *slot = None;
        }
        result
    }

    async fn review_operation(&self, op: &str, request: &Value) -> Result<Value> {
        let source = {
            let guard = self.session.lock().await;
            let session = guard.as_ref().context("Open a source first")?;
            ensure!(
                request["sessionId"].as_str() == Some(&session.source.session_id),
                "Source session changed"
            );
            session.source.clone()
        };
        if op == "review-status" {
            let value = crate::discovery::status(&source).await?;
            let mut guard = self.session.lock().await;
            if let Some(session) = guard
                .as_mut()
                .filter(|s| s.source.session_id == source.session_id)
            {
                session.review_ready = value["validated"] == true;
            }
            return Ok(value);
        }
        if op == "relationship-records" {
            let value = tokio::time::timeout(
                Duration::from_secs(30),
                crate::discovery::records(
                    &source,
                    request["id"].as_str().context("Missing relationship ID")?,
                    request["offset"].as_u64().unwrap_or(0).try_into()?,
                ),
            )
            .await
            .context("Record lookup timed out; try a smaller table or add an endpoint index")??;
            ensure!(
                self.session
                    .lock()
                    .await
                    .as_ref()
                    .is_some_and(|s| s.source.session_id == source.session_id),
                "Source changed during record lookup"
            );
            return Ok(value);
        }
        if matches!(op, "review-validate" | "review-prepare") {
            if let Some(session) = self.session.lock().await.as_mut() {
                session.validation = None;
            }
        }
        let id = request["requestId"]
            .as_str()
            .context("Missing request ID")?
            .to_string();
        let (running, notify) = self.start(&id, Some("Cancel the running operation first"))?;
        let execution = async {
            let mut child = tokio::process::Command::new(std::env::current_exe()?)
                .arg("--review-worker")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true)
                .spawn()?;
            let mut stdin = child.stdin.take().unwrap();
            stdin
                .write_all(&serde_json::to_vec(
                    &json!({"source":source,"request":request}),
                )?)
                .await?;
            drop(stdin);
            let mut output = vec![];
            child
                .stdout
                .take()
                .unwrap()
                .take((query::RESULT_BYTES + 1) as u64)
                .read_to_end(&mut output)
                .await?;
            ensure!(
                output.len() <= query::RESULT_BYTES,
                "Review response exceeds 10 MiB; select fewer columns"
            );
            ensure!(child.wait().await?.success(), "Review worker failed");
            let value: Value = serde_json::from_slice(&output)?;
            if let Some(error) = value["error"].as_str() {
                bail!("{error}");
            }
            anyhow::Ok(value["ok"].clone())
        };
        let result = tokio::select! { _ = notify.notified() => Err(anyhow::anyhow!("Operation cancelled")), result = execution => result };
        drop(running);
        let mut value = result?;
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().context("Source closed")?;
        ensure!(
            session.source.session_id == source.session_id,
            "Source changed during review"
        );
        if matches!(op, "review-validate" | "review-prepare") {
            session.validation = None;
            if value["receipt"].is_object()
                && value["findings"].as_array().is_some_and(|fs| {
                    fs.iter().all(|f| {
                        matches!(
                            f["kind"].as_str(),
                            Some("null-endpoint" | "missing-endpoint")
                        )
                    })
                })
            {
                let token = uuid::Uuid::new_v4().to_string();
                session.validation = Some((
                    token.clone(),
                    serde_json::from_value(if op == "review-prepare" {
                        value["mapping"].clone()
                    } else {
                        request["mapping"].clone()
                    })?,
                    serde_json::from_value(value["receipt"].take())?,
                ));
                value["validationId"] = json!(token);
            }
        }
        Ok(value)
    }

    fn settings(&self) -> Result<Settings> {
        let path = self.config.join("settings.json");
        let settings = if path.exists() {
            source::read_json(&path)?
        } else {
            Settings::default()
        };
        validate_settings(&settings)?;
        Ok(settings)
    }

    fn source_settings(&self, source: &Source) -> Result<Settings> {
        let settings = source
            .workspace
            .settings
            .clone()
            .map_or_else(|| self.settings(), Ok)?;
        validate_settings(&settings)?;
        Ok(settings)
    }

    async fn refresh_interaction_demo(&self) -> Result<()> {
        let _lock = self.demo.lock().await;
        refresh_interaction_demo(&self.config.join("interaction-demo"), &self.config).await
    }

    /// The app reopens its last source while it lists sources, so opening this host's own
    /// interaction demo refreshes it first. True when `path` is that demo.
    async fn refresh_before_open(&self, path: &Path) -> bool {
        let demo = self.config.join("interaction-demo").canonicalize().ok();
        let own = demo.is_some() && demo == path.canonicalize().ok();
        if own {
            // The existing files may still open; the source list reports the failure.
            if let Err(error) = self.refresh_interaction_demo().await {
                eprintln!("DataProbe interaction demo was not refreshed: {error:#}");
            }
        }
        own
    }

    fn project_path(&self, request: &Value) -> Result<PathBuf> {
        let id = request["id"].as_str().context("Missing project ID")?;
        let id = uuid::Uuid::parse_str(id).context("Invalid project ID")?;
        Ok(self.config.join("projects").join(format!("{id}.json")))
    }

    fn save_workspace(
        &self,
        source: &Source,
        workspace: &Workspace,
        expected: u64,
    ) -> Result<Workspace> {
        let path = if let Some(project) = &source.project {
            self.project_path(&json!({"id":project.id}))?
        } else {
            self.config.join(format!("{}.json", source.source_id))
        };
        let _lock = lock_file(&path)?;
        let mut project = if source.project.is_some() {
            Some(
                source::read_json::<Project>(&path)
                    .context("Project was deleted; reopen a source")?,
            )
        } else {
            None
        };
        let current: Workspace = if let Some(project) = &project {
            project.workspace.clone()
        } else if path.exists() {
            source::read_json(&path)?
        } else {
            Workspace::default()
        };
        ensure!(
            current.revision == expected,
            "Workspace changed in another window. Reopen the source and retry your edit."
        );
        let mut next = workspace.clone();
        next.revision = current.revision + 1;
        if let Some(project) = project.as_mut() {
            project.workspace = next.clone();
            write_json(&path, project)?;
        } else {
            write_json(&path, &next)?;
        }
        Ok(next)
    }
}

/// Write the interaction demo if it is missing or outdated. A workspace saved against an older
/// demo takes priority over the new defaults, so it gets their map columns here, once: a pair
/// cleared later stays cleared.
pub async fn refresh_interaction_demo(demo: &Path, config: &Path) -> Result<()> {
    if !crate::fixture::interaction_demo(demo).await? {
        return Ok(());
    }
    let demo = demo.canonicalize()?;
    let defaults: Workspace = source::read_json(&demo.join("hdc-demo-workspace.json"))?;
    let saved = config.join(format!("{}.json", source::source_id(&demo)));
    if saved.exists() {
        let _lock = lock_file(&saved)?;
        // Opening the demo reports an unreadable workspace; it does not stop the source list.
        if let Ok(mut workspace) = source::read_json::<Workspace>(&saved) {
            if adopt_map_columns(&mut workspace, &defaults) {
                write_json(&saved, &workspace)?;
            }
        }
    }
    let Ok(projects) = std::fs::read_dir(config.join("projects")) else {
        return Ok(());
    };
    for path in projects.filter_map(|entry| Some(entry.ok()?.path())) {
        // The project list reports unreadable files; they do not stop the demo.
        if path.extension().is_none_or(|e| e != "json")
            || !source::read_json::<Project>(&path).is_ok_and(|p| Path::new(&p.info.path) == demo)
        {
            continue;
        }
        let _lock = lock_file(&path)?;
        // The other host may have deleted it since the check above.
        let Ok(mut project) = source::read_json::<Project>(&path) else {
            continue;
        };
        if adopt_map_columns(&mut project.workspace, &defaults) {
            write_json(&path, &project)?;
        }
    }
    Ok(())
}

/// Copy default map columns to saved types that have none and still read the same table.
fn adopt_map_columns(workspace: &mut Workspace, defaults: &Workspace) -> bool {
    let table = |workspace: &Workspace, label: &str| {
        let nodes = &workspace.mapping.as_ref()?.nodes;
        Some(nodes.iter().find(|n| n.label == label)?.table.clone())
    };
    let mut changed = false;
    for (label, default) in &defaults.appearance {
        if default.latitude.is_none() || table(workspace, label) != table(defaults, label) {
            continue;
        }
        if let Some(style) = workspace.appearance.get_mut(label) {
            if style.latitude.is_none() && style.longitude.is_none() {
                style.latitude = default.latitude.clone();
                style.longitude = default.longitude.clone();
                changed = true;
            }
        }
    }
    if changed {
        // Another window holding the old workspace must reopen before it saves.
        workspace.revision += 1;
    }
    changed
}

/// Keep a stable lock inode across atomic replacement and project deletion.
fn lock_file(path: &std::path::Path) -> Result<std::fs::File> {
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))?;
    file.lock_exclusive()?;
    Ok(file)
}

fn project_name(request: &Value) -> Result<String> {
    let name = request["name"]
        .as_str()
        .context("Missing project name")?
        .trim();
    ensure!(
        !name.is_empty() && name.chars().count() <= 80 && !name.chars().any(char::is_control),
        "Use a project name of 1–80 characters without control characters"
    );
    Ok(name.into())
}

pub(crate) fn validate_preferences(workspace: &Workspace) -> Result<()> {
    if let Some(visual) = &workspace.visual {
        crate::visual::validate(visual)?;
    }
    if let Some(workbench) = &workspace.workbench {
        inspection::validate_workbench(workbench)?;
    }

    if let Some(settings) = &workspace.settings {
        validate_settings(settings)?;
    }
    ensure!(
        workspace.query.as_ref().is_none_or(|q| q.len() <= 16_384),
        "Query exceeds 16 KiB"
    );
    query::typed_parameters(&workspace.query_parameters)?;
    ensure!(
        workspace
            .sql_query
            .as_ref()
            .is_none_or(|q| q.len() <= 16_384),
        "SQL query exceeds 16 KiB"
    );
    query::typed_parameters(&workspace.sql_query_parameters)?;
    ensure!(
        workspace.saved_queries.len() <= 100,
        "At most 100 saved queries are supported"
    );
    let mut ids = std::collections::HashSet::new();
    let mut names = std::collections::HashSet::new();
    for saved in &workspace.saved_queries {
        ensure!(
            !saved.id.trim().is_empty()
                && saved.id.len() <= 80
                && !saved.id.chars().any(char::is_control)
                && ids.insert(saved.id.as_str()),
            "Saved query IDs must be unique and nonempty"
        );
        let name = saved.name.trim();
        ensure!(
            !name.is_empty()
                && name.chars().count() <= 80
                && !name.chars().any(char::is_control)
                && names.insert(name.to_lowercase()),
            "Saved query names must be unique and contain 1–80 characters"
        );
        ensure!(
            !saved.query.trim().is_empty() && saved.query.len() <= 16_384,
            "Saved query text must contain 1–16384 bytes"
        );
        query::typed_parameters(&saved.parameters)?;
        crate::visual::validate_saved(saved)?;
    }
    ensure!(
        workspace.layouts.iter().all(|(view, layout)| matches!(
            view.as_str(),
            "schema" | "explore"
        ) && matches!(
            layout.as_str(),
            "force" | "tree" | "sequence" | "chord"
        ) || (view == "explore" && layout == "map")),
        "Unknown graph layout"
    );
    Ok(())
}

/// Replace complete configuration files atomically so readers never see partial JSON.
fn write_json(path: &std::path::Path, value: &impl serde::Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    // Refuse what read_json would refuse, so a save can't lock the user out of the file.
    ensure!(
        bytes.len() <= source::METADATA_LIMIT,
        "This would save more than 1 MiB; remove some saved queries or styles and try again"
    );
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp)?;
        std::io::Write::write_all(&mut file, &bytes)?;
        file.sync_all()?;
        std::fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    Ok(result?)
}

fn validate_settings(settings: &Settings) -> Result<()> {
    ensure!(
        matches!(settings.theme.as_str(), "light" | "dark" | "system"),
        "Choose light or dark mode"
    );
    ensure!(
        (1..=5000).contains(&settings.node_limit),
        "Graph node limit must be between 1 and 5000"
    );
    ensure!(
        (30..=300).contains(&settings.node_distance),
        "Node distance must be between 30 and 300"
    );
    ensure!(
        (64..=65536).contains(&settings.embedding_budget_mib),
        "Embedding memory must be between 64 MiB and 64 GiB"
    );
    Ok(())
}

fn validate_appearance_for_source(workspace: &Workspace, source: &Source) -> Result<()> {
    let mapping = source.mapping.as_ref();
    for (label, style) in &workspace.appearance {
        let node = mapping
            .and_then(|m| m.nodes.iter().find(|n| n.label == *label))
            .context("Appearance refers to an unknown node type")?;
        validate_appearance(style)?;
        if let Some(display) = &style.display {
            ensure!(
                source
                    .tables
                    .iter()
                    .any(|t| t.name == node.table && t.fields.iter().any(|f| f.name == *display)),
                "Appearance refers to an unknown display property"
            );
        }
        validate_coordinates(style, source.tables.iter().find(|t| t.name == node.table))?;
    }
    Ok(())
}

/// Map coordinates come in pairs of numeric columns of the node type's own table.
fn validate_coordinates(style: &Appearance, table: Option<&Table>) -> Result<()> {
    match (&style.latitude, &style.longitude) {
        (None, None) => Ok(()),
        (Some(latitude), Some(longitude)) => {
            for column in [latitude, longitude] {
                let field = table
                    .and_then(|t| t.fields.iter().find(|f| &f.name == column))
                    .with_context(|| format!("Unknown coordinate column {column}"))?;
                ensure!(
                    ["Int", "UInt", "Float", "Decimal"]
                        .iter()
                        .any(|prefix| field.data_type.starts_with(prefix)),
                    "Coordinate column {column} is not numeric"
                );
            }
            Ok(())
        }
        _ => bail!("Choose both a latitude and a longitude column, or neither"),
    }
}

fn validate_appearance(style: &Appearance) -> Result<()> {
    for template in [&style.display_template, &style.subtitle_template]
        .into_iter()
        .flatten()
    {
        ensure!(
            template.len() <= 2000,
            "Display template exceeds 2000 bytes"
        );
    }
    static ICONS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    let names = ICONS.get_or_init(|| {
        serde_json::from_str(include_str!("free-icons.json"))
            .expect("valid bundled Font Awesome icon manifest")
    });
    ensure!(
        [
            "circle", "person", "building", "flask", "database", "file", "globe", "code", "book",
            "bolt", "users", "folder"
        ]
        .contains(&style.icon.as_str())
            || names
                .binary_search_by(|name| name
                    .as_str()
                    .cmp(style.icon.strip_prefix("solid:").unwrap_or(&style.icon)))
                .is_ok(),
        "Choose an available Font Awesome Free icon"
    );
    validate_color(&style.color)?;
    ensure!(
        (5..=24).contains(&style.size),
        "Node radius must be between 5 and 24"
    );
    Ok(())
}

/// All canvas colors are opaque hex values, never CSS or executable content.
fn validate_color(color: &str) -> Result<()> {
    ensure!(
        color.len() == 7
            && color.starts_with('#')
            && color[1..].bytes().all(|b| b.is_ascii_hexdigit()),
        "Use a color in #RRGGBB form"
    );
    Ok(())
}

#[cfg(test)]
mod map_validation {
    use super::*;

    fn table() -> Table {
        let field = |name: &str, data_type: &str| Field {
            name: name.into(),
            data_type: data_type.into(),
            nullable: true,
            children: vec![],
        };
        Table {
            name: "people".into(),
            path: "/people.lance".into(),
            version: 1,
            rows: None,
            fields: vec![
                field("lat", "Float64"),
                field("lon", "Float32"),
                field("id", "Int64"),
                field("city", "Utf8"),
            ],
        }
    }

    fn style(latitude: Option<&str>, longitude: Option<&str>) -> Appearance {
        Appearance {
            icon: "person".into(),
            color: "#123456".into(),
            size: 10,
            display: None,
            display_template: None,
            subtitle_template: None,
            latitude: latitude.map(Into::into),
            longitude: longitude.map(Into::into),
        }
    }

    #[test]
    fn coordinates_are_a_pair_of_numeric_columns() {
        let t = table();
        assert!(validate_coordinates(&style(None, None), Some(&t)).is_ok());
        assert!(validate_coordinates(&style(Some("lat"), Some("lon")), Some(&t)).is_ok());
        assert!(validate_coordinates(&style(Some("id"), Some("lat")), Some(&t)).is_ok());
        assert!(validate_coordinates(&style(Some("lat"), None), Some(&t)).is_err());
        assert!(validate_coordinates(&style(None, Some("lon")), Some(&t)).is_err());
        assert!(validate_coordinates(&style(Some("city"), Some("lon")), Some(&t)).is_err());
        assert!(validate_coordinates(&style(Some("missing"), Some("lon")), Some(&t)).is_err());
        assert!(validate_coordinates(&style(Some("lat"), Some("lon")), None).is_err());
    }

    #[test]
    fn map_layout_is_for_explore_only() {
        let mut workspace = Workspace::default();
        workspace.layouts.insert("explore".into(), "map".into());
        assert!(validate_preferences(&workspace).is_ok());
        workspace.layouts.insert("schema".into(), "map".into());
        assert!(validate_preferences(&workspace).is_err());
    }
}
