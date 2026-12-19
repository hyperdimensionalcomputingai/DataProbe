# Embedding viewer: design

**Status:** approved and built, 30 November 2026 · **Branch:** `feat/embedding-viewer`

DataProbe gets a view that places a table's vector embeddings on their first principal components, in 2D
or 3D. Selecting a point lists its K nearest neighbours by cosine similarity, with K adjustable. Points
are coloured by a chosen column, every value with a colour. Its data comes from DataProbe's own sources,
not from a descriptor file.

## Design summary

| Area | DataProbe implementation |
|---|---|
| Finding vectors | Detected from the schema; no descriptor (see Detection) |
| Projection | Randomized SVD in Rust, fixed seed, 3 components, sign-fixed, applied to unit-length vectors so the plot agrees with cosine neighbours; explained variance reported |
| Memory cap | Byte budget set in Settings (default 512 MiB); **evenly spaced** sample across the table, not the first rows |
| Cache | One space per session, freed on close, on opening another source or on choosing another table |
| Nearest | **K adjustable** (1–100, default 10), exact cosine of full vectors |
| Colour | Any scalar column; **every value coloured**, cycling through 8 colours; the legend lists the 12 commonest |
| Rendering | `react-force-graph-2d` / `-3d` with every node pinned at its projection (3D loaded lazily) |
| Inspector | Entity, vector stats (norm, positive share, first values, projected coordinates), nearest list; for a mapped node table it reuses DataProbe's own `inspect` and Properties |

## Detection

An **embedding column** is a column whose Arrow type is `FixedSizeList<Float16 | Float32 | Float64>` with
size ≥ 8: shorter float lists are usually coordinates, such as a 2-value location, which unit scaling would
collapse onto a line. Variable-length `List<Float>` is not accepted (see Decisions).

Detection runs in the frontend, from data the app already has. `Source.tables[].fields[]` carries each
column's Arrow type string, for example `FixedSizeList(768 x Float32)`, and its child field. A small pure
helper does the check:

```ts
// packages/app/embeddings.ts
export function embeddingColumns(source: Source): EmbeddingColumn[] // table, column, dimension, rows, label
// data_type matches /^FixedSizeList\((\d+) x / and children[0].data_type is Float16|Float32|Float64
```

- No table has one: the nav entry still appears, without a badge, and the view explains which column to
  add and that **Refresh source** picks it up. Someone still learning to encode records as hypervectors
  can find the feature before their data has one.
- A **Column** picker at the top of the view always lists them as `table.column · 768-d`.
  With one column it is greyed out and the view opens
  straight onto it, so the control is in the same place once a second column is added.

The Rust side checks the type again when it opens a space, because that is the trust boundary. The
renderer's guess is never trusted.

## Where the projection runs: the Rust core

It runs in `crates/dataprobe-core`, in a new module `embedding.rs`, for these reasons:

- The vectors are in Lance, which only the core reads. The web host has no Lance access.
- Moving the vectors to the renderer costs too much. 100k × 768 float32 is 300 MB as binary and
  several times that as the JSON the RPC uses. Only coordinates and names cross to the renderer.
- Both hosts get it for free, because both go through `Service::dispatch`.

### Pipeline (`embedding-open`)

1. **Validate.** The session matches, the table exists in `source.tables`, and the column has the
   embedding type. Read the dimension `d` from the Arrow type.
2. **Size.** Compute `rows_max = BUDGET / (4 · d)` (float32). If the table has more rows than that,
   choose `rows_max` evenly spaced row offsets. Otherwise read every row.
3. **Read.** Use Lance `take` (for a sample) or a projected `scan` (for all rows), streaming in batches.
   Each batch's vectors are cast to float32 and written into one preallocated `Vec<f32>` of
   `rows · d`, so peak memory is the budget plus one batch. Null vectors are skipped and counted.
   Also read the key column, plus the name column (the mapping's `display` for a node table, otherwise
   the first string column).
4. **Normalise.** Scale every row to unit length, keeping its norm. Cosine similarity then becomes a dot
   product.
5. **Project.** Use randomized SVD: centre the vectors, sketch with a seeded Gaussian of width k + 10, run
   3 power iterations with QR, then SVD the small matrix. The result
   has 3 components with signs fixed and the share of variance each explains. The QR and the small SVD
   use `nalgebra`, which `lance-index` already brings in. It becomes a direct dependency pinned to the
   same version, so no new crate is compiled. The loops over the vectors use `rayon`, also already in
   the lock. The projection runs on the unit-length vectors, so that what looks close on the plot agrees
   with the cosine neighbours. Lance's own `lance_index::vector::pca` was not used: it builds the full
   d × d covariance matrix and decomposes all of it, which is far too slow for 10,000-dimension
   hypervectors and reports no explained variance. The work runs on the query runtime (`spawn_blocking`) and
   can be cancelled through the existing `requestId` / `cancel` path.
6. **Hold.** Store the result in the session as one Arrow `RecordBatch`:

   | column | type |
   |---|---|
   | `row` | UInt64, the row offset in the table |
   | `key` | the key's own type |
   | `name` | Utf8 |
   | `x`, `y`, `z` | Float32 |
   | `norm` | Float32 |
   | `vector` | FixedSizeList<Float32, d>, unit length |

   Alongside it, the session keeps `explained: [f32; 3]`, the table version and the column name.
7. **Return.** The renderer gets the metadata (dimension, table rows, loaded rows, whether it was
   sampled, explained variance, null count) and the points to draw. Points are sent columnar
   (`{ name: [...], x: [...], y: [...], z: [...] }`), not as an array of objects. This keeps 25k points
   around 1.5 MB, well under `RESULT_BYTES`.

### Not persisted

The space lives only in `Session.embedding: Option<Space>`. It is never written to the workspace, the
project JSON, the config directory or the Lance source. At most one space exists per session. It is
dropped when:

- the user picks another table or column, which replaces it;
- `open`, `close` or `project-create` replaces the session;
- **Refresh source** or another source change starts a new session, which drops it.

`embedding-nearest` and `embedding-groups` match the space only on table and column, not on the table
version. Until the session is replaced, they keep answering from the version the space was read from.

The viewer's own UI choices (table, K, colour-by column, 2D/3D) stay in React state for now. See Open
questions about saving them in the workspace.

## Memory limits

There are two caps, and the view always says which one applied.

| Cap | Default | Bounds | Why |
|---|---|---|---|
| `BUDGET` (memory) | 512 MiB of float32 vectors; **Settings › Embedding memory**, 64 MiB–64 GiB, saved with the other settings (or the project's) | Rows loaded, projected and searched for neighbours | Holds the full vectors needed for exact cosine. d=384 → 349k rows, d=768 → 174k, d=1536 → 87k, d=10,000 → 13k |
| `DRAW_MAX` (renderer) | 25,000 points | Points sent to and drawn by force-graph | force-graph draws every node each frame on canvas or WebGL. Pan and zoom stay smooth up to a few tens of thousands |

- When `loaded > DRAW_MAX`, the drawn points are an even stride through the loaded rows. The selection
  and its neighbours are always drawn, even when the stride would skip them.
- Status line examples:
  - `12,400 rows · 768 dimensions · first three components explain 41.2% of the variance`
  - `Loaded an even sample of 174,762 of 2,000,000 rows (512 MiB for 768-dimension vectors) · drawing 25,000 · neighbours are searched among loaded rows`
- A table too wide for even 1,000 rows within the budget (d > ~134k) is refused with a message that
  names the dimension and the budget.
- `DRAW_MAX` is a constant with a `shortcut:` comment. The buffer is reserved with `try_reserve_exact`,
  so a budget larger than the machine can give fails with a message instead of aborting.

## TopK search (`embedding-nearest`)

The request is `{ sessionId, row, k }`. The response is the selected row's vector statistics,
its entity if the table is a mapped node table, and `k` neighbours `{ row, key, name, similarity }`,
most similar first.

- The search is exact and brute force over the loaded unit vectors: one pass of dot products, then
  `select_nth_unstable` for the top k. For 174k × 768 that is about 134 M multiply-adds, tens of
  milliseconds. No index is built or needed.
- `k` is clamped to 1–100. The control is a number stepper in the inspector, next to the "Nearest" heading.
  Changing it re-requests the search; nothing is reprojected.
- Similarity is always computed on the **full** vectors, never on the projection.
- Clicking a neighbour selects it. If a neighbour is outside the drawn stride, it is added to
  the drawn points.

## Cluster (colour) controls (`embedding-groups`)

DataProbe lets you pick any scalar column and colours every value of it:

- **Colour by:** a select listing the table's scalar columns (string, boolean, integer, date) plus
  **None**. For a mapped node table the default is its first non-key string column. Otherwise the default
  is None.
- **Colours:** there is no count to set. Each value's colour is its rank among the column's values
  (commonest first), modulo the palette's 8 hues, so colours repeat past the eighth value. A legend lists
  the 12 commonest values with their counts and says how many more there are. An earlier version had a
  2–8 "Groups" stepper with a grey "other"; it did nothing visible whenever the column had fewer values
  than the setting, and Colour by already decides how many colours are needed.
- The request is `{ sessionId, table, column, colourBy }`. It reads that column for the loaded row offsets
  (Lance `take`) and returns `{ values: [...12], counts: [...12], distinct, ranks }`, with one rank per
  drawn point. Changing the column never reprojects.
- The palette is categorical and readable in both themes. The app's `hdc-style.json` palette has only 6
  low-contrast colours, so the viewer gets an 8-colour categorical palette of its own, with light and
  dark steps checked for colour-blind separation against each theme's canvas. Rather than invent more
  hues, colours repeat past the eighth value, so two values can share one; the legend and hover names
  tell them apart. In a scatter every pair of colours can meet, so values beyond the third rely on the
  legend (with counts) and hover names as well as colour. Selection uses `--accent` and faded points use
  `--line`.

## UI entry point and column picker

- **Nav:** a new item, **Embeddings**, after Schema in the sidebar nav (`ProbeApp.tsx` around line 1802).
  It appears whenever a source is open, and its badge shows the number of embedding columns
  `embeddingColumns` finds, if any.
- **View:** `view` gains `"embeddings"`, rendered by a new `EmbeddingView.tsx`:
  the plot on the left and an inspector on the right.
- **Plot controls:** **Column** picker (greyed out with a single embedding column), 2D/3D, Colour by,
  then the status line. Fit, zoom in and zoom out sit on the plot, as in the graph view.
- **Inspector:** before anything is selected, it shows the table, column, dimension and sample note.
  After a selection, a mapped node table offers **Properties**, which opens the app's own inspector on the
  entity, and **Show in graph**, which reads the node through `inspect`, adds it to the graph, switches
  to it and opens its first-degree neighbourhood (the graph's Neighbours action). Clicking a point on the
  plot opens the graph's action ring around it, with **Explore graph** doing the same. In
  every case it shows the vector statistics and the nearest list with the K control.
- Opening a space shows a progress state with Cancel. The work can take seconds for a large table.
- It works without a graph mapping. A raw directory of Lance tables with a vector column can be viewed
  before any graph is defined, with key = row offset and name = first string column.

## Files

| File | Change |
|---|---|
| `crates/dataprobe-core/src/embedding.rs` | **new**: read and sample, normalise, project, nearest, groups; unit tests for projection (a known low-rank matrix recovers its components and variance) and nearest |
| `crates/dataprobe-core/src/service.rs` | `Session.embedding`; three ops: `embedding-open`, `embedding-nearest`, `embedding-groups` |
| `crates/dataprobe-core/Cargo.toml` | `nalgebra = "=0.33.3"` and `rayon` (both already in the lock) |
| `crates/dataprobe-core/src/model.rs`, `packages/app/types.ts`, Settings dialog | `embeddingBudgetMib` setting, default 512 |
| `packages/app/embeddings.ts` (+ test) | `embeddingColumns` detection; the group palette |
| `packages/app/EmbeddingView.tsx` | **new**: the view |
| `packages/app/ProbeApp.tsx` | nav item and view case, a few lines |
| `packages/app/style.css` | view layout |
| `package.json` | `react-force-graph-3d` 1.29.2 (brings `three`), lazy-loaded |
| `docs/embedding-viewer.md`, `USAGE.md` | this design; a short usage section |

No changes in either host (`apps/desktop`, `apps/web`, `crates/dataprobe-server`), because the ops go
through the existing RPC.

**Overlap with the schema viewer work:** both touch the `view` union and nav in `ProbeApp.tsx`. The
embedding change there is a few lines, and whichever merges second rebases.

## Decisions (30 November 2026)

- Clusters mean colour-by-column. No k-means.
- The memory budget defaults to 512 MiB and is set in Settings.
- TopK searches the loaded rows only.
- Variable-length `List<Float>` columns are not detected; view choices are not saved; PCA only; force-graph
  stays the renderer.

## Later

- A vector table keyed to a node table but stored apart from it is coloured only by its own columns. Joining on the key would let it colour by the node's properties.
