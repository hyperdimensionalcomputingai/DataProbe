# DataProbe

[![Latest release](https://img.shields.io/github/v/release/hyperdimensionalcomputingai/DataProbe?label=latest%20release)](https://github.com/hyperdimensionalcomputingai/DataProbe/releases/latest)

DataProbe is an interactive desktop app for exploring high-dimensional data (embeddings or hypervectors) and connected data (graphs) over Lance datasets. For graph traversal, it runs read-only Cypher on [lance-csr](https://lance-csr.hdclabs.ai/), the same engine you use from Python and Rust, so queries you build in DataProbe carry over to your code.

For vectors, DataProbe picks up any column that stores a fixed-size list of at least 8 floats and plots it in 3D on its first three principal components (PCA). Text embeddings and hypervectors appear as point clouds in the same app as the graph they belong to. Select a point to list its nearest neighbours by cosine similarity, and inspect its record's properties.

Both views read one copy of your data, stored in Lance. There is no export into a separate graph database or vector store to keep in sync: the graph is a mapping over your existing Lance tables, and vectors are read straight from their columns. That is the design intent behind [lance-csr](https://github.com/hyperdimensionalcomputingai/lance-csr), which builds its graph index over relationship tables already stored in Lance. DataProbe never writes to your source tables.

Start with the [desktop installation guide](docs/install-dataprobe.md), then [open the built-in demo and run a query](docs/getting-started.md). To run DataProbe from a source checkout instead, see [Startup and validation](#startup-and-validation).

## DataProbe and lance-csr

DataProbe is designed as a natural complement to lance-csr: where lance-csr queries graphs over Lance datasets from code, DataProbe lets you explore the same single copy of your data visually, graphs and high-dimensional vectors alike.

A DataProbe workspace graph mapping describes the same graph as a lance-csr `GraphConfig`: each node type is a `node_table(label, primary_key)` and each relationship is a `rel_table(type, from, to, src, dst)`. A complete, validated mapping opens directly; **Edit mapping** lets you revise ambiguous table roles and optional record keys. Mappings live in DataProbe’s workspace; descriptor JSON is an explicit import.

DataProbe browses local Lance schemas, visualizes bounded connected graphs, runs read-only Cypher through Rust `lance-csr`, and inspects node/relationship properties. The **Schema** view is also an interactive graph: types are nodes and declared relationships are directed edges. Customize node-type icons, colors, sizes and display names in **Schema → select a type → Appearance**. Changes preview immediately and save automatically. Named projects keep separate configurations, even when they use the same source.

Read the [usage guide](USAGE.md) for sources, mappings, projects, Cypher and Query Builder. The [local tools walkthrough](USAGE.md#local-query-and-exploration-tools) covers query sessions, saved explorations and local output documents.

## Desktop installers

Download the installer for your computer from the [latest release](https://github.com/hyperdimensionalcomputingai/DataProbe/releases/latest), then follow the [installation guide](docs/install-dataprobe.md). File names include the version, such as `DataProbe-0.2.0-macos-arm64.dmg`.

The interface and desktop icon use the [HDC Labs website/blog palette](https://hyperdimensionalcomputing.ai/blog/):
near-black `#0A0A0D`, warm white `#F1F0EC`, paper `#FAF9F6`, copper `#CD6F3E`
and peach `#F2B088`. Light-mode accent text uses deeper copper `#A45128` for contrast.
The icon source is `apps/desktop/app-icon.svg`; regenerate with `npx tauri icon apps/desktop/app-icon.svg --output .runtime/brand-icons`
and copy the desktop assets into `apps/desktop/src-tauri/icons/`.

## A tour of a Nobel laureate mentorship network

The images below demonstrate the UI of DataProbe on a dataset of Nobel laureates that can be found [here](https://github.com/hyperdimensionalcomputingai/composable-hdc-vs-graphrag). It is one Lance dataset: 3,447 scholars, laureates and the people who taught or studied with them, joined by 5,566 `MENTORED` relationships. Each scholar also carries a 4,096-dimension structural hypervector, encoded from their place in the mentorship graph.

**Graph.** One Cypher query returns everyone within two hops of Niels Bohr: 156 scholars and 186 mentorships, with Bohr at the hub and Ernest Rutherford's students forming a ring of their own.

![Explore graph: everyone within two mentorship hops of Niels Bohr, laid out as a force graph with names](assets/readme/graph-niels-bohr.png)

**Embeddings in 3D.** The structural hypervectors projected to 3D. Niels Bohr is selected, with spokes to his ten nearest neighbours by cosine similarity, among them Max Born, Arnold Sommerfeld and Erwin Schrödinger. Orange points are laureates.

![3D embeddings: Niels Bohr's structural hypervector with spokes to his ten nearest neighbours](assets/readme/embeddings-niels-bohr-3d.png)

**Embeddings in 2D.** The same hypervectors in 2D. Names appear as you zoom in, and nobody needs to be selected to read the map.

![2D embeddings: thousands of scholars' structural hypervectors, laureates in orange, with names](assets/readme/embeddings-2d.png)

**Schema tables.** The Lance tables behind the graph: both columns of `MENTORED` point at `Scholar.id`, and the vector columns sit alongside the other properties.

![Schema tables: the MENTORED relationship table joined to the Scholar node table](assets/readme/schema-tables.png)

## Startup and validation

Host prerequisites: macOS Apple Silicon, Xcode Command Line Tools, Rust 1.95 or later, Node 22 or later with npm, Python 3, `protoc`, and `just`. Tauri's [platform prerequisites](https://v2.tauri.app/start/prerequisites/) apply. Install Rust with rustup and the other command-line tools with your package manager. Startup detects an installed stable Rust toolchain even when a shell login file has omitted it from PATH.

```sh
just start          # Tauri desktop, including its development frontend
just start desktop --desktop-icon # Tauri desktop plus a bundled shortcut on macOS Desktop
just start web      # Built React assets + real local Rust HTTP service
just stop           # Stop only runtime process groups started by this checkout
just test           # React contracts + real Lance/Rust integration tests
just smoke          # HTTP security, real queries, paging, cancellation, source checksums
just build          # React and native/server debug binaries with embedded UI assets
just lint           # Frontend formatting + Rust clippy, when clippy is installed
```

The first startup downloads locked npm/Cargo dependencies and compiles Lance/DataFusion; allow several minutes. It generates deterministic synthetic research and interaction graphs as **real Lance tables** under `.runtime/data/demo` and `.runtime/data/interaction-demo`, creates missing application workspace storage, builds the UI, starts the chosen host, and waits for readiness. Repeated startup preserves data/preferences and reuses dependencies. No credentials, models, LLM, Python Lance runtime, sibling repository or investigation service are required.

Logs are `.runtime/web.log` and `.runtime/desktop.log`. Browsing is read-only; appearance/mappings live outside the source directory in the [platform workspace directory](docs/installation.md#workspace-and-updates), shared by both local hosts. Drag positions are stored locally by source and pinned table versions. `just stop` preserves all of these files. An installed desktop app uses your home directory as its default source root; the startup commands use the repository's demo data root unless overridden.

The empty Explore page offers **Open dataset…** and **Explore demo**. Once a dataset is open, the first item in the left panel shows it; its menu offers **Open dataset…**, recent datasets and **Close dataset**, which returns to this page and stops DataProbe reopening it on the next load. A standalone desktop app prepares the synthetic Lance demo under the workspace directory’s `demo` folder; custom data roots are never initialized.

`just start desktop --desktop-icon` builds the macOS `.app` bundle and creates a Desktop shortcut to that local build. It leaves an existing unrelated Desktop item untouched. For released installers, use the [desktop installation guide](docs/install-dataprobe.md).
For macOS, drag the downloaded app into Applications and create an alias to that
installed app if desired. A development shortcut into `target/debug` remains tied
to its checkout and does not follow installed release updates.

Set `PROBE_ROOT` to an **existing** directory to use your own data. Custom roots are inspected without initialization or demo generation:

```sh
PROBE_ROOT=/absolute/path/to/data just start web
```

`PROBE_CONFIG` selects a different workspace directory; point both hosts at the same one to share appearance settings. `PROBE_PORT` changes the browser service port (default 3917). Restart with `just stop` before changing runtime configuration. `PROBE_NO_OPEN=1` suppresses Chrome launch for terminal-only checks. The earlier `PROBE_*` names still work; when both are set, `PROBE_*` wins.

## Canvas interactions and demo

The first graph shows a short hint with these gestures; the **?** button in the canvas controls brings it back.

Right-click a node for the circular action menu; right-click the stage for global
saved queries. A selected node's Properties panel lists its type's saved queries,
which add their results to the canvas. Double-click toggles neighbor expansion or a group. Dragging
an expanded group keeps its members contained after release, including when
manual pins are released. Use
Ctrl-drag (or the rectangle tool) to select nodes and relationships, and click the
stage to clear selection. Pins, hiding, grouping and virtual values change the
view only; they never edit Lance records.

**Tools → Grouping & virtual properties** configures property-based groups
and bounded Cypher projections. Appearance supports primary/subtitle field
expressions such as `{make} {model}` and `{city|upper}`. Saved queries can be global
or scoped to a node type, with typed parameter dialogs and validation. Text predicates accept ordinary bound values (`CONTAINS $name`); prompts support exact Int64 integers, JSON lists/maps, booleans and optional null values. Parameter
guidance is available through the info icon beside the dialog title. Tab accepts
the highlighted editor completion. See the [interaction walkthrough](examples/interaction-demo/README.md)
and [keyboard shortcuts](USAGE.md#keyboard-shortcuts).

New sources use the bundled **HDC Labs** graph style: warm orange and neutrals.
**Settings → Graph styles** applies it or saves a named copy of the current colors,
icons, sizes and primary/subtitle templates. Saved styles are reusable across
projects in the same local workspace; Light/Dark interface mode stays separate.
See [named styles](USAGE.md#named-graph-styles).

The updated **Explore demo** uses checked-in synthetic people/vehicle records:
14 nodes, 16 relationships, a Toyota group, an age-bin virtual property and five
scoped/global saved queries. Startup generates real local Lance tables; it needs
no external dataset or service. The original research demo remains
available through Open dataset….

## Supported sources and mapping

Open a single `.lance` directory for schema inspection, or a local directory whose immediate children are `.lance` table directories. Table names, versions, live row counts, Arrow property types and nested fields remain useful without a graph mapping. Counts use handles opened through lance-csr’s `open_lance_dataset`, with Lance 13 metadata counting that respects deletions. Remote stores, catalogs and nonstandard LanceDB layouts are outside this release.

Opening a new directory brings up **Review graph**. DataProbe suggests node identities and relationship endpoints from up to 1,024 sampled rows per table; column names are hints, not requirements. Change each table's role to **Nodes**, **Relationships**, or **Exclude**, then choose the identity and endpoint columns from the controls. A relationship needs a type and two endpoints, with no separate relationship ID required. A node still needs a unique, non-null identity. Suggestions and sampled matches are not validated mappings.

Select **Open graph** to validate the selected keys and endpoint columns. If DataProbe reports warnings and offers **Open graph with warnings**, review the affected rows before choosing whether to continue with the valid connections. Fix any blocking issues before trying again. DataProbe saves an accepted mapping in its own workspace directory without writing `probe.json` or changing source tables. **Edit mapping** returns to the same controls. Advanced JSON import remains available.

On reopen or **Refresh source**, DataProbe checks the directory inventory and manifest/schema fingerprints. Unchanged checks are reused; changed node keys also invalidate referencing endpoint checks. New tables do not interrupt a valid existing graph: **New tables found — Review mappings** offers suggestions for the additions. They join the graph only after acceptance. Explicit exclusions are remembered. Changed mapped data requires revalidation; missing mapped tables are reported for correction. Filesystem watching is not enabled.

Version-1 `probe.json` descriptors are supported as initial mappings. A saved workspace takes precedence. A descriptor example for advanced use:

```json
{
  "version": 1,
  "nodes": [
    {"label":"Person","table":"people","key":"id","display":"name"}
  ],
  "edges": [
    {"label":"KNOWS","table":"knows","key":"edge_id","source":"src","target":"dst","sourceType":"Person","targetType":"Person"}
  ]
}
```

Every node type names a key column. Relationship `key` is optional: omit it to group records by relationship type and ordered source/destination identities. The canvas shows one logical relationship per triple; its inspector's **Records** selector and pages retain all original rows and their individual properties. Raw Cypher rows and counts are not deduplicated. A supplied relationship key preserves separate parallel relationships. Avoid borrowing a repeating endpoint as a record key.

Endpoint columns must have the same Arrow types as the referenced node keys. The review workflow supports integer and text identities, including UUID strings, without rounding integers through JavaScript. Unsigned identity values above the signed 64-bit range must be represented as text. Binary UUID identities are explicitly unsupported in this workflow; binary properties remain browsable. Nested properties retain their Arrow types. The first version uses one graph role/type per table and single-column node identities. Empty tables or ambiguous references require a manual choice. Discovery has a 10-second deadline and 32 MiB sample budget; incomplete suggestions remain editable and require full validation.

This descriptor establishes a **graph mapping**, not a persisted CSR index. Sessions query pinned Lance tables on demand and build graph indexes in memory; the app never builds a durable index or rewrites source schemas/data. Each table is pinned to its opened version. Reopening the source is the explicit refresh operation; the version set is not a cross-table transaction.

## Exploration and Cypher

Selecting a source opens **Schema** immediately. Black circular badges show live source counts for each node and relationship type, including zero counts. Counts use the opened table versions, exclude deleted rows, and are independent of the displayed graph limit.

Projects are listed under **Saved projects** in the **Open dataset…** dialog, reached from the dataset menu at the top of the left panel; use it to **Create**, **Open**, **Rename**, or **Delete** a project. First open a dataset and optionally customize it, then enter a name under **Create from current source**. The new project captures its database path, validated graph mapping, node appearance, theme, node limit, query text, and schema/Explore layout choices. Each project's row opens it; the **…** menu reveals Rename and Delete. Deleting an open project closes it and removes only its saved configuration, never database files. Multiple projects may reference the same source with independent settings.

Project edits save automatically; wait for **Saved** in the left panel before quitting. Switching sources/projects drains pending edits first. Failed writes remain visible and retryable; **Discard and reload** restores the saved project when an external edit caused a revision conflict. **Open dataset…** leaves the named project and opens an independent source workspace; create another project to save that source under a new name. Existing source-based appearance settings remain available and seed a project when created. Query results are regenerated, not stored. Opening a project shows its schema using current database versions; a restored project query waits for an explicit Run. A moved/missing source or a path outside the browser host's configured data root produces an error without replacing the currently open project.

Projects live in the [platform workspace directory](docs/installation.md#workspace-and-updates) under `projects/<uuid>.json` (or `PROBE_CONFIG/projects`). Desktop and Chrome share this catalog when configured to use the same directory. Projects reference local database files rather than copying them; moving to another machine requires those files at the saved path. Manually dragged node positions remain local to each host and pinned table version, isolated by project.

**Settings → Export project JSON** downloads/saves a versioned project configuration with source reference, mapping, appearance, display settings, layouts, current query and saved queries. **Import project JSON** in Settings or Projects previews a file and creates a separately named project. Reconnect its source in the import dialog if the path has moved; it must be inside the configured data root and match the imported mapping. Exports contain no database rows, credentials, query results or dragged positions. Import validates the configuration before saving and never replaces an existing project.

Use **Saved queries** beside the Cypher editor to name and save the current query, edit or rename it, load it into the editor, run it, or delete it. Each project owns its library. Without a project, the panel lists the dataset's own saved queries to load or run; create a project to add, edit or delete them. Queries generated by Query Builder retain their bound filter values when saved.

The sun/moon button in the top bar switches **Light** and **Dark** mode. Use the **Settings** cog at the bottom of the left panel to save the theme, the maximum displayed node count (**500 by default**, adjustable from **1 to 5,000**), and Force-layout node distance (**30 by default**, adjustable from **30 to 300** graph units). Distance is the gap between linked nodes' borders, and DataProbe widens it by 0.1 units per displayed node, so a 500-node sample spreads out while a handful of nodes stays close. Distance applies in Explore and Schema; fixed layouts keep their own spacing. With a project open, these settings belong to that project; otherwise they update the app defaults. Preferences survive restarts in both hosts. A lower node limit immediately trims the displayed Explore graph; after raising it, re-sample or rerun your query to fetch more nodes. Schema always shows every mapped type. **Settings → About DataProbe** shows the version and links to lance-csr and this repository.

The first **Explore graph** visit loads a bounded graph sample, including disconnected components and isolated nodes, without an untyped query expanding across all label/type combinations. Returning from Table or Schema keeps the graph and query. **Open graph** still offers a randomly seeded breadth-first sample, filling from additional components and isolated nodes until the selected limit. Pan, zoom, fit, drag, select nodes/relationships, and reveal type filters as needed. **Explore as table** and the query result Nodes/Relationships tabs provide keyboard-accessible selection; **Back to graph** restores the graph. Records show path names/relationship types directly and compact previews of nested values. Click a row number once to read all returned fields in the inspector; nested objects are shown as labeled paths and simple lists stay inline. Large values use a single load-more action instead of nested disclosure controls. Node/relationship tables also show property previews. Selecting an entity highlights its source table and opens the property inspector. Close the inspector or collapse/resize the query dock to reclaim space.

**Query Builder** opens from the sidebar, the graph toolbar or a selected node, relationship, or schema type. Its left-to-right canvas builds fixed multi-hop paths and branches: select any pattern node, then choose a schema-valid relationship to add the next hop. The **×** on a node's corner, or Delete on a selected node or relationship, removes that node and everything after it; **Undo** restores it. Drag empty canvas space or Shift-scroll to pan; use the mouse wheel, arrow/numeric keypad, and the retained zoom and Fit buttons to inspect longer paths. Select a node or relationship to filter it, including starts with, ends with, and contains for text properties. **Generate Cypher** opens the generated query; it matches the connected pattern and returns its node and relationship variables for graph preview and staging. Anchors and filters use bound parameters, and a result limit stays in the generated query. **Generate preview** shows the matched graph without changing the active query. **Stage selected** adds a preview node or a relationship with its endpoints; **Stage results** merges the full preview into Explore. Staging keeps the dialog open and deduplicates by stable identity within the graph limit. The generated Cypher can be loaded into the editor or named in Saved queries. Preview queries use the same read-only engine and limits while retaining the active query records and pagination. Optional branches and nested filter groups are outside this release.

The layers icon beside the fit/zoom controls reveals **Force**, **Tree**, **Sequence**, and **Chord** layouts in both graph views. Tree uses a spanning forest to handle cyclic graphs while keeping all actual edges visible; Sequence follows result order and does not imply chronology. Named projects save their layout choices across hosts. Outside a project, layout choices stay local to the source/version and graph mode; drag positions always stay local to each host.

The editor supports schema-based autocomplete for mapped labels, relationship types, properties and Cypher keywords, along with syntax highlighting, Run, Cancel and Cmd/Ctrl+Enter. Suggestions do not execute queries. Use labels from your mapping:

```cypher
MATCH (p:Person)-[r:KNOWS]->(f)
RETURN p, r, f
LIMIT 50
```

Untyped one-hop patterns are supported across the mapped relationship types, including `MATCH (a)-[]-(b) RETURN a,b` and `MATCH path = (a)-[]-(b) RETURN path`. Node identities remain scoped to their types even when numeric keys overlap. Undirected matches include both orientations while retaining self-loops and parallel edges. Existing query/result limits apply.

```cypher
MATCH path = (a:Person)-[:KNOWS]->(b:Person)
RETURN path
LIMIT 50
```

```cypher
MATCH (p:Person)
RETURN count(*) AS total
```

Nodes, relationships, named paths and relationship lists retain their graph identity and direction. Scalars/aggregates remain tables. Whole-entity graph conversion follows parsed MATCH/WITH bindings; ambiguous multi-label/UNION whole-entity projections stay tabular unless the engine returns typed path/entity records. Ordinary scalar columns never manufacture a graph.

## Limits

- Graph opening: at most 64 discovered tables. There is no cap on table size: Lance tables are read on demand, so only what is displayed is loaded.
- Graph acceleration: integer endpoint keys use an in-memory CSR; other relationships use joins. DataProbe neither loads nor writes persistent CSR files.
- Samples and query graphs: at most the configured node limit (default 500, maximum 5,000) and twice as many edges. These are display bounds, not measured capacity claims. Partial displays are labeled.
- Query results: 5,000 retained rows, 100 rows per page, and a conservative 5 MiB row budget. Paging reads retained results rather than rerunning the query.
- One active query per host session; queries have no time limit, and Cancel stops the query. Queries run in the host on the open graph's engine, which is built once in the background when the graph opens and keeps its in-memory CSR, so only a query sent before it is ready waits for it. An engine panic fails only that query, but there is **no per-query memory limit**: a runaway query uses the host's memory. Rich paths can materialize their bounded source inventory, and blocking operators can use additional memory.
- Multiple `UNWIND` clauses are rejected because the pinned upstream engine can panic on that shape. Other engine-supported read-only Cypher semantics apply; unsupported queries produce visible errors.
- All 1,422 Font Awesome Free Solid icons are bundled locally, with search and progressive catalog browsing. Palette/custom colors, node radius (5–24), icon and display property save per node type. Concurrent workspace writes use revision checks and file locking; a conflicting edit asks you to reopen the source and retry. Run `npm run sync:icons` after updating Font Awesome; tests keep the backend allowlist aligned with the installed catalog.
- This is a local single-user release. Installers are published on [GitHub Releases](https://github.com/hyperdimensionalcomputingai/DataProbe/releases). Interactive Windows/Linux desktop behavior, remote multi-user hosting, hard memory quotas, large-scale capacity and pixel parity across OS webviews remain unqualified. Publisher signing and notarization are deferred.

The browser service binds only to loopback, validates host/origin and uses an in-memory session credential. Both adapters restrict opening to the configured source root, including canonical symlink containment. The native adapter uses Tauri commands and an explicit folder dialog; no HTTP server is required for desktop operation.

## Architecture

`packages/app` contains the shared React application and provider contract with no Tauri imports. `apps/web` supplies HTTP access; `apps/desktop` supplies native IPC and dialog access. `dataprobe-core` owns schema, mapping, identity, queries and atomic workspace persistence. `dataprobe-server` is a thin loopback/static-assets host. Both executables run queries through the same core.

The `lance-csr` dependency accepts 0.19.2 and later 0.19.x patch releases, and `Cargo.lock` records the exact build; minor releases (0.20 and up) need a deliberate bump. 0.10.0 was the first with optional mapping keys ([upstream PR #151](https://github.com/hyperdimensionalcomputingai/lance-csr/pull/151)). No sibling checkout is required. Commit dependency lockfiles when changing the engine.

See the [usage guide](USAGE.md) and [installation and qualification records](docs/installation.md) for scope and remaining qualification work.

---

DataProbe is an independent, local-first open-source reader maintained by [HDC Labs](https://www.hyperdimensionalcomputing.ai). Enterprise products are developed separately; this app has no Enterprise gates or hosted collaboration.

The [0.8.0 alignment review](docs/lance-csr-0.8.0-review.md) records data-access changes, validation and upstream gaps.

The discovery integration scenarios run with `mbx test --locked -p dataprobe-core --test discovery`. `python3 scripts/discovery-smoke.py` exercises the real HTTP host and review workers through mbx, including remembered mappings, new tables, exclusions and rejection of stale validation receipts.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
