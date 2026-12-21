//! Embedding spaces for the viewer. One table's vectors are read into memory, scaled to unit length and
//! placed on their first three principal components. Nothing here is written anywhere: a space lives in
//! its session as an Arrow batch and is dropped with it (docs/embedding-viewer.md).
use crate::{
    model::*,
    values::{RowCondition, RowOperator},
};
use anyhow::{anyhow, ensure, Context, Result};
use arrow::{
    array::{
        Array, ArrayRef, AsArray, BooleanArray, FixedSizeListArray, Float32Array, RecordBatch,
        StringArray, UInt64Array,
    },
    compute::{cast, concat_batches, filter_record_batch},
    datatypes::{DataType, Field as ArrowField, Float32Type, Schema, UInt64Type},
};
use futures::TryStreamExt;
use lance::{
    dataset::{Dataset, ProjectionRequest},
    index::DatasetIndexExt,
};
use nalgebra::DMatrix;
use rayon::prelude::*;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

/// shortcut: beyond this many points the viewer draws an even stride of the loaded rows; switch the
/// renderer to a WebGL scatter when hundreds of thousands must be seen at once.
pub const DRAW_MAX: usize = 25_000;
pub const MAX_K: usize = 100;
/// The legend lists this many of the commonest values; every value is still coloured.
pub const LEGEND_MAX: usize = 12;
/// Maximum matched rows returned in one `embedding-find` response.
pub const FIND_MAX: usize = 500;
/// Maximum unloaded matched rows whose vectors are read and projected per search.
pub const UNLOADED_MAX: usize = 256;
/// Maximum quick-search suggestions returned while typing.
pub const SUGGEST_MAX: usize = 20;
/// A table must fit at least this many rows (or all of its rows) in the budget to be viewed.
const MIN_ROWS: usize = 1_000;
const CHUNK: usize = 4_096;
pub const MIN_DIMENSION: i32 = 8;

/// The dimension of an embedding column: a fixed-size list of at least `MIN_DIMENSION` floats.
/// Shorter float lists are usually coordinates (a location, a colour), not embeddings.
pub fn dimension(data_type: &DataType) -> Option<usize> {
    match data_type {
        DataType::FixedSizeList(child, size)
            if *size >= MIN_DIMENSION && child.data_type().is_floating() =>
        {
            Some(*size as usize)
        }
        _ => None,
    }
}

struct Groups {
    column: String,
    values: Vec<String>,
    counts: Vec<usize>,
    /// Each loaded row's value as its rank among the values, commonest first.
    ranks: Vec<u32>,
}

type CachedText = Arc<(String, Vec<Option<String>>)>;

/// One table's vectors held for viewing.
pub struct Space {
    pub table: String,
    pub column: String,
    path: String,
    version: u64,
    /// Present when the table is a mapped node table: (source ID, label) for entity IDs.
    entity: Option<(String, String)>,
    key_column: Option<String>,
    name_column: Option<String>,
    /// `row` (offset in the table), `key` (mapped node tables only), `name`, `x`, `y`, `z`, `norm`,
    /// and `vector` (scaled to unit length, so cosine similarity is a dot product).
    batch: RecordBatch,
    dimension: usize,
    stored: String,
    mean: Vec<f32>,
    axes: [Vec<f32>; 3],
    explained: [f64; 3],
    total: usize,
    skipped: usize,
    sampled: bool,
    budget_mib: usize,
    colourable: Vec<String>,
    text_columns: Vec<String>,
    default_colour: Option<String>,
    drawn: Vec<usize>,
    /// Sorted table row offsets of `drawn` points (same order as `drawn`), so `find()` can mark
    /// every matching drawn point in a compact bitset without loading extra state.
    drawn_rows: Vec<u64>,
    groups: Mutex<Option<Groups>>,
    /// Single cached non-`name` text column for quick-search suggestions on loaded rows.
    /// Wrapped in `Arc` so concurrent callers keep a consistent `(column, values)` snapshot.
    cached_text: Mutex<Option<CachedText>>,
}

/// Reads, samples and projects one embedding column of a source table.
pub async fn open(source: &Source, table: &str, column: &str, budget_mib: usize) -> Result<Space> {
    let info = source
        .tables
        .iter()
        .find(|t| t.name == table)
        .context("Table is not in this source")?;
    let dataset =
        lance_csr::open_lance_dataset(&info.path, Some(info.version), &Default::default()).await?;
    let schema: Schema = dataset.schema().into();
    let field = schema
        .field_with_name(column)
        .map_err(|_| anyhow!("{table} has no column {column}"))?;
    let dimension = dimension(field.data_type()).with_context(|| {
        format!("{table}.{column} is not an embedding column: it must be a fixed-size list of at least {MIN_DIMENSION} floats, not {}", field.data_type())
    })?;
    let DataType::FixedSizeList(child, _) = field.data_type() else {
        unreachable!()
    };
    let stored = child.data_type().to_string();
    let node = source
        .mapping
        .as_ref()
        .and_then(|m| m.nodes.iter().find(|n| n.table == table));
    let text = |f: &&Arc<ArrowField>| {
        matches!(
            f.data_type(),
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
        )
    };
    let name = node
        .and_then(|n| n.display.clone())
        .or_else(|| schema.fields().iter().find(text).map(|f| f.name().clone()));
    let text_columns: Vec<String> = schema
        .fields()
        .iter()
        .filter(text)
        .filter(|f| f.name() != column)
        .map(|f| f.name().clone())
        .collect();
    let key = node.map(|n| n.key.clone());
    let colourable: Vec<String> = info
        .fields
        .iter()
        .filter(|f| f.children.is_empty() && f.data_type != "Null" && f.name != column)
        .map(|f| f.name.clone())
        .collect();
    let default_colour = schema
        .fields()
        .iter()
        .filter(text)
        .map(|f| f.name().clone())
        .find(|f| Some(f) != name.as_ref() && Some(f) != key.as_ref());

    let total = dataset.count_rows(None).await?;
    let rows_max = budget_mib * 1024 * 1024 / (4 * dimension);
    ensure!(
        rows_max >= total.min(MIN_ROWS),
        "{dimension}-dimension vectors are too wide: only {rows_max} rows fit in {budget_mib} MiB. Raise Embedding memory in Settings."
    );
    let wanted = total.min(rows_max);
    let offsets = spread(wanted, total);
    let mut vectors: Vec<f32> = vec![];
    vectors.try_reserve_exact(wanted * dimension).map_err(|_| {
        anyhow!("Not enough memory for {wanted} vectors of {dimension} dimensions; lower Embedding memory in Settings")
    })?;
    let mut columns = vec![column.to_string()];
    columns.extend(key.iter().chain(&name).cloned());
    columns.dedup();
    let mut parts = vec![];
    for chunk in offsets.chunks(CHUNK) {
        let batch = dataset
            .take(
                chunk,
                ProjectionRequest::from_columns(&columns, dataset.schema()),
            )
            .await?;
        let list = batch.column_by_name(column).unwrap().as_fixed_size_list();
        let values = cast(list.values(), &DataType::Float32)?;
        let values = values.as_primitive::<Float32Type>();
        let mut keep = Vec::with_capacity(batch.num_rows());
        for i in 0..batch.num_rows() {
            let start = list.value_offset(i) as usize;
            let row = &values.values()[start..start + dimension];
            let ok = list.is_valid(i)
                && values.slice(start, dimension).null_count() == 0
                && row.iter().all(|v| v.is_finite());
            if ok {
                vectors.extend_from_slice(row);
            }
            keep.push(ok);
        }
        let names: ArrayRef = match &name {
            Some(n) => cast(batch.column_by_name(n).unwrap(), &DataType::Utf8)?,
            None => Arc::new(StringArray::from_iter_values(
                chunk.iter().map(|r| format!("Row {r}")),
            )),
        };
        let mut part: Vec<(&str, ArrayRef)> =
            vec![("row", Arc::new(UInt64Array::from(chunk.to_vec())))];
        if let Some(k) = &key {
            part.push(("key", batch.column_by_name(k).unwrap().clone()));
        }
        part.push(("name", names));
        parts.push(filter_record_batch(
            &RecordBatch::try_from_iter(part)?,
            &BooleanArray::from(keep),
        )?);
    }
    let loaded = vectors.len() / dimension;
    ensure!(
        loaded >= 2,
        "{table}.{column} has fewer than two vectors without nulls to place"
    );
    let norms: Vec<f32> = vectors
        .par_chunks_mut(dimension)
        .map(|row| {
            let norm = dot(row, row).sqrt();
            if norm > 0.0 {
                row.iter_mut().for_each(|v| *v /= norm);
            }
            norm
        })
        .collect();
    let Projection {
        coords,
        explained,
        mean,
        axes,
    } = project(&vectors, dimension);
    let base = concat_batches(&parts[0].schema(), &parts)?;
    let mut columns: Vec<(String, ArrayRef)> = base
        .schema()
        .fields()
        .iter()
        .map(|f| f.name().clone())
        .zip(base.columns().iter().cloned())
        .collect();
    for (axis, name) in ["x", "y", "z"].iter().enumerate() {
        columns.push((
            name.to_string(),
            Arc::new(Float32Array::from_iter_values(
                coords.iter().map(|c| c[axis]),
            )),
        ));
    }
    columns.push(("norm".into(), Arc::new(Float32Array::from(norms))));
    columns.push((
        "vector".into(),
        Arc::new(FixedSizeListArray::try_new(
            Arc::new(ArrowField::new("item", DataType::Float32, false)),
            dimension as i32,
            Arc::new(Float32Array::from(vectors)),
            None,
        )?),
    ));
    let drawn: Vec<usize> = spread(loaded.min(DRAW_MAX), loaded)
        .into_iter()
        .map(|i| i as usize)
        .collect();
    let batch = RecordBatch::try_from_iter(columns)?;
    let loaded_row_offsets = batch
        .column_by_name("row")
        .unwrap()
        .as_primitive::<UInt64Type>()
        .values();
    let drawn_rows: Vec<u64> = drawn.iter().map(|&i| loaded_row_offsets[i]).collect();
    Ok(Space {
        table: table.into(),
        column: column.into(),
        path: info.path.clone(),
        version: info.version,
        entity: node.map(|n| (source.source_id.clone(), n.label.clone())),
        key_column: key,
        name_column: name,
        batch,
        dimension,
        stored,
        mean,
        axes,
        explained,
        total,
        skipped: wanted - loaded,
        sampled: wanted < total,
        budget_mib,
        colourable,
        text_columns,
        default_colour,
        drawn,
        drawn_rows,
        groups: Mutex::new(None),
        cached_text: Mutex::new(None),
    })
}

/// `count` evenly spaced offsets in `0..total`, first included.
fn spread(count: usize, total: usize) -> Vec<u64> {
    (0..count)
        .map(|i| (i as u128 * total as u128 / count as u128) as u64)
        .collect()
}

impl Space {
    fn floats(&self, name: &str) -> &[f32] {
        self.batch
            .column_by_name(name)
            .unwrap()
            .as_primitive::<Float32Type>()
            .values()
    }

    fn unit(&self) -> &[f32] {
        self.batch
            .column_by_name("vector")
            .unwrap()
            .as_fixed_size_list()
            .values()
            .as_primitive::<Float32Type>()
            .values()
    }

    fn len(&self) -> usize {
        self.batch.num_rows()
    }

    fn name(&self, i: usize) -> &str {
        self.batch
            .column_by_name("name")
            .unwrap()
            .as_string::<i32>()
            .value(i)
    }

    fn id(&self, i: usize) -> Option<String> {
        let (source, label) = self.entity.as_ref()?;
        let key = crate::values::value(self.batch.column_by_name("key")?.as_ref(), i);
        Some(entity_id(source, label, &key))
    }

    fn rank(&self, i: usize) -> Option<u32> {
        self.groups.lock().unwrap().as_ref().map(|g| g.ranks[i])
    }

    fn point(&self, i: usize) -> Value {
        let row = self
            .batch
            .column_by_name("row")
            .unwrap()
            .as_primitive::<UInt64Type>()
            .value(i);
        json!({"i": i, "row": row, "name": self.name(i), "id": self.id(i), "rank": self.rank(i),
            "x": self.floats("x")[i], "y": self.floats("y")[i], "z": self.floats("z")[i]})
    }

    /// What the viewer needs to draw: the space's description and its drawn points, columnar.
    pub fn summary(&self) -> Value {
        let (x, y, z) = (self.floats("x"), self.floats("y"), self.floats("z"));
        json!({
            "table": self.table, "column": self.column, "dimension": self.dimension, "stored": self.stored,
            "label": self.entity.as_ref().map(|e| &e.1), "total": self.total, "loaded": self.len(),
            "skipped": self.skipped, "sampled": self.sampled, "budgetMib": self.budget_mib,
            "explained": self.explained, "colourable": self.colourable, "colourBy": self.default_colour,
            "textColumns": self.text_columns, "searchColumn": self.name_column,
            "keyColumn": self.key_column,
            "points": {
                "i": self.drawn,
                "name": self.drawn.iter().map(|&i| self.name(i)).collect::<Vec<_>>(),
                "x": self.drawn.iter().map(|&i| x[i]).collect::<Vec<_>>(),
                "y": self.drawn.iter().map(|&i| y[i]).collect::<Vec<_>>(),
                "z": self.drawn.iter().map(|&i| z[i]).collect::<Vec<_>>(),
            },
        })
    }

    fn row_name(&self, batch: &RecordBatch, idx: usize, row: u64) -> Result<String> {
        let Some(n) = &self.name_column else {
            return Ok(format!("Row {row}"));
        };
        let text = cast(batch.column_by_name(n).unwrap(), &DataType::Utf8)?;
        let text = text.as_string::<i32>();
        Ok(if text.is_valid(idx) {
            text.value(idx).to_string()
        } else {
            format!("Row {row}")
        })
    }

    fn row_entity_id(&self, batch: &RecordBatch, idx: usize) -> Option<String> {
        let (source, label) = self.entity.as_ref()?;
        let key_col = self.key_column.as_ref()?;
        let key = crate::values::value(batch.column_by_name(key_col)?.as_ref(), idx);
        Some(entity_id(source, label, &key))
    }

    fn loaded_rows(&self) -> &[u64] {
        self.batch
            .column_by_name("row")
            .unwrap()
            .as_primitive::<UInt64Type>()
            .values()
    }

    fn project_unit(&self, unit: &[f32]) -> [f32; 3] {
        let mut out = [0f32; 3];
        for (axis_i, axis) in self.axes.iter().enumerate() {
            let mut sum = 0f32;
            for ((&v, &m), &a) in unit.iter().zip(&self.mean).zip(axis) {
                sum += (v - m) * a;
            }
            out[axis_i] = sum;
        }
        out
    }

    fn nearest_response(
        &self,
        point: Value,
        unit: &[f32],
        norm: f32,
        skip: Option<usize>,
        k: usize,
    ) -> Value {
        let d = self.dimension;
        json!({
            "point": point,
            "vector": {
                "dimension": d, "stored": self.stored, "norm": norm,
                "positive": unit.iter().filter(|v| **v > 0.0).count() as f64 / d as f64,
                "first": unit.iter().take(16).map(|v| v * norm).collect::<Vec<_>>(),
            },
            "nearest": top_k_query(self.unit(), d, unit, skip, k).into_iter()
                .map(|(i, similarity)| { let mut p = self.point(i); p["similarity"] = json!(similarity); p })
                .collect::<Vec<_>>(),
        })
    }

    /// One loaded row: its vector's description and its `k` nearest loaded rows by cosine similarity.
    pub fn nearest(&self, at: usize, k: usize) -> Result<Value> {
        ensure!(at < self.len(), "No such row in this embedding view");
        let d = self.dimension;
        let norm = self.floats("norm")[at];
        let vector = &self.unit()[at * d..(at + 1) * d];
        Ok(self.nearest_response(self.point(at), vector, norm, Some(at), k))
    }

    /// One row by table offset (for unloaded matches returned by `find`): reads its single vector,
    /// projects it onto the space's PCA axes, and compares it against the loaded rows.
    pub async fn nearest_row(&self, row: u64, k: usize) -> Result<Value> {
        if let Ok(at) = self.loaded_rows().binary_search(&row) {
            return self.nearest(at, k);
        }
        let dataset =
            lance_csr::open_lance_dataset(&self.path, Some(self.version), &Default::default())
                .await?;
        let mut columns = vec![self.column.clone()];
        columns.extend(self.key_column.iter().chain(&self.name_column).cloned());
        columns.dedup();
        let batch = dataset
            .take(
                &[row],
                ProjectionRequest::from_columns(&columns, dataset.schema()),
            )
            .await?;
        ensure!(batch.num_rows() == 1, "No such row {row} in {}", self.table);
        let list = batch
            .column_by_name(&self.column)
            .unwrap()
            .as_fixed_size_list();
        ensure!(list.is_valid(0), "Row {row} has an empty vector");
        let d = self.dimension;
        let values = cast(list.values(), &DataType::Float32)?;
        let values = values.as_primitive::<Float32Type>();
        let (unit_vec, norm) = extract_unit_vector(list, values, d, 0)
            .with_context(|| format!("Row {row} has a null or non-finite vector"))?;
        let coords = self.project_unit(&unit_vec);
        let name = self.row_name(&batch, 0, row)?;
        let id = self.row_entity_id(&batch, 0);
        let point = json!({
            "i": Value::Null, "row": row, "name": name, "id": id, "rank": Value::Null,
            "x": coords[0], "y": coords[1], "z": coords[2], "loaded": false,
        });
        Ok(self.nearest_response(point, &unit_vec, norm, None, k))
    }

    /// Quick-search suggestions over loaded rows only (no whole-table scan). Reuses the in-memory
    /// `name` column when searching it, or caches at most one other text column at a time.
    /// Stops once `SUGGEST_MAX` matches are found so common prefixes stay instantaneous.
    pub async fn suggest(&self, column: &str, text: &str) -> Result<Value> {
        ensure!(
            self.text_columns.iter().any(|c| c == column),
            "{} has no text column {column}",
            self.table
        );
        let needle = text.trim().to_lowercase();
        if needle.is_empty() {
            return Ok(json!({"column": column, "suggestions": [], "more": false}));
        }
        let use_name = self.name_column.as_deref() == Some(column);
        let mut suggestions = Vec::with_capacity(SUGGEST_MAX);
        let mut more = false;
        if use_name {
            for i in 0..self.len() {
                let val = self.name(i);
                if val.to_lowercase().contains(&needle) {
                    if suggestions.len() < SUGGEST_MAX {
                        suggestions.push(
                            json!({"i": i, "row": self.loaded_rows()[i], "value": val, "name": val}),
                        );
                    } else {
                        more = true;
                        break;
                    }
                }
            }
        } else {
            let cached = {
                let guard = self.cached_text.lock().unwrap();
                guard.as_ref().filter(|entry| entry.0 == column).cloned()
            };
            let entry = match cached {
                Some(entry) => entry,
                None => {
                    let vals = self.read_loaded_column(column).await?;
                    let fresh = Arc::new((column.to_string(), vals));
                    *self.cached_text.lock().unwrap() = Some(fresh.clone());
                    fresh
                }
            };
            for (i, val) in entry.1.iter().enumerate() {
                let Some(val) = val else { continue };
                if val.to_lowercase().contains(&needle) {
                    if suggestions.len() < SUGGEST_MAX {
                        suggestions.push(
                            json!({"i": i, "row": self.loaded_rows()[i], "value": val, "name": self.name(i)}),
                        );
                    } else {
                        more = true;
                        break;
                    }
                }
            }
        }
        Ok(json!({"column": column, "suggestions": suggestions, "more": more}))
    }

    async fn read_loaded_column(&self, column: &str) -> Result<Vec<Option<String>>> {
        let dataset: Dataset =
            lance_csr::open_lance_dataset(&self.path, Some(self.version), &Default::default())
                .await?;
        let rows = self.loaded_rows();
        let mut values: Vec<Option<String>> = Vec::with_capacity(rows.len());
        for chunk in rows.chunks(CHUNK) {
            let batch = dataset
                .take(
                    chunk,
                    ProjectionRequest::from_columns([column], dataset.schema()),
                )
                .await?;
            let text = cast(batch.column(0), &DataType::Utf8)?;
            let text = text.as_string::<i32>();
            values.extend(
                (0..text.len()).map(|i| text.is_valid(i).then(|| text.value(i).to_string())),
            );
        }
        Ok(values)
    }

    /// Searches the whole pinned table using `RowCondition`s, projecting only the condition
    /// columns and `_rowoffset`. Every matching already-drawn point is recorded in `drawnBits`
    /// (a compact base64 bitset indexed by position in `summary.points.i`). The result list is
    /// capped at `FIND_MAX`, and unloaded matches projected on demand are capped at `UNLOADED_MAX`.
    pub async fn find(&self, conditions: &[RowCondition]) -> Result<Value> {
        if conditions.is_empty() {
            return Ok(json!({
                "total": 0,
                "shown": 0,
                "drawnMatches": 0,
                "drawnBits": "",
                "matches": [],
                "unloadedCapped": false,
                "unindexed": [],
            }));
        }
        let dataset: Dataset =
            lance_csr::open_lance_dataset(&self.path, Some(self.version), &Default::default())
                .await?;
        let schema: Schema = dataset.schema().into();
        let filter = compile_filter(&schema, &self.colourable, conditions)?;

        let mut cond_cols: Vec<String> = conditions.iter().map(|c| c.field.clone()).collect();
        cond_cols.dedup();
        let unindexed = find_unindexed_columns(&dataset, conditions).await;
        let mut proj_cols = cond_cols.clone();
        proj_cols.push("_rowoffset".into());

        let mut scan = dataset.scan();
        scan.project(&proj_cols)?.filter(&filter)?;
        let mut stream = scan.try_into_stream().await?;

        let mut total = 0usize;
        let mut drawn_matches = 0usize;
        let mut drawn_bits = vec![0u8; self.drawn.len().div_ceil(8)];
        let mut drawn_cursor = 0usize;
        let drawn_rows = &self.drawn_rows;
        let mut kept: Vec<(u64, Vec<Value>)> = Vec::new();
        while let Some(batch) = stream.try_next().await? {
            let n = batch.num_rows();
            total += n;
            let offsets = batch
                .column_by_name("_rowoffset")
                .context("Lance scan did not return _rowoffset")?
                .as_primitive::<UInt64Type>();
            for r in 0..n {
                let row = offsets.value(r);
                let hit = if drawn_cursor < drawn_rows.len() {
                    let cur = drawn_rows[drawn_cursor];
                    if row == cur {
                        let pos = drawn_cursor;
                        drawn_cursor += 1;
                        Some(pos)
                    } else if row > cur {
                        let tail = &drawn_rows[drawn_cursor..];
                        match tail.binary_search(&row) {
                            Ok(rel) => {
                                let pos = drawn_cursor + rel;
                                drawn_cursor = pos + 1;
                                Some(pos)
                            }
                            Err(rel) => {
                                drawn_cursor += rel;
                                None
                            }
                        }
                    } else {
                        drawn_rows.binary_search(&row).ok()
                    }
                } else if drawn_rows.last().is_some_and(|&last| row <= last) {
                    drawn_rows.binary_search(&row).ok()
                } else {
                    None
                };
                if let Some(pos) = hit {
                    let mask = 1 << (pos & 7);
                    if drawn_bits[pos >> 3] & mask == 0 {
                        drawn_bits[pos >> 3] |= mask;
                        drawn_matches += 1;
                    }
                }
                if kept.len() < FIND_MAX {
                    let vals = conditions
                        .iter()
                        .map(|c| {
                            crate::values::value(
                                batch.column_by_name(&c.field).unwrap().as_ref(),
                                r,
                            )
                        })
                        .collect();
                    kept.push((row, vals));
                }
            }
        }

        let loaded_rows = self.loaded_rows();
        let (xs, ys, zs) = (self.floats("x"), self.floats("y"), self.floats("z"));
        let mut matches: Vec<Value> = Vec::with_capacity(kept.len());
        let mut unloaded_positions: Vec<(usize, u64)> = Vec::new();

        for (row, vals) in kept {
            if let Ok(i) = loaded_rows.binary_search(&row) {
                matches.push(json!({
                    "i": i,
                    "row": row,
                    "name": self.name(i),
                    "id": self.id(i),
                    "x": xs[i],
                    "y": ys[i],
                    "z": zs[i],
                    "loaded": true,
                    "values": vals,
                }));
            } else {
                let pos = matches.len();
                matches.push(json!({
                    "i": Value::Null,
                    "row": row,
                    "name": format!("Row {row}"),
                    "id": Value::Null,
                    "x": Value::Null,
                    "y": Value::Null,
                    "z": Value::Null,
                    "loaded": false,
                    "values": vals,
                }));
                unloaded_positions.push((pos, row));
            }
        }

        let unloaded_capped = unloaded_positions.len() > UNLOADED_MAX;
        let to_project = &unloaded_positions[..unloaded_positions.len().min(UNLOADED_MAX)];
        if !to_project.is_empty() {
            let mut take_cols = vec![self.column.clone()];
            take_cols.extend(self.key_column.iter().chain(&self.name_column).cloned());
            take_cols.dedup();
            let offsets: Vec<u64> = to_project.iter().map(|(_, r)| *r).collect();
            let batch = dataset
                .take(
                    &offsets,
                    ProjectionRequest::from_columns(&take_cols, dataset.schema()),
                )
                .await?;
            let list = batch
                .column_by_name(&self.column)
                .unwrap()
                .as_fixed_size_list();
            let d = self.dimension;
            let values = cast(list.values(), &DataType::Float32)?;
            let values = values.as_primitive::<Float32Type>();
            let names = match &self.name_column {
                Some(n) => Some(cast(batch.column_by_name(n).unwrap(), &DataType::Utf8)?),
                None => None,
            };
            let name_arr = names.as_ref().map(|a| a.as_string::<i32>());

            for (idx, &(pos, row)) in to_project.iter().enumerate() {
                let Some((unit, _)) = extract_unit_vector(list, values, d, idx) else {
                    continue;
                };
                let p = self.project_unit(&unit);
                let name = match name_arr {
                    Some(arr) if arr.is_valid(idx) => arr.value(idx).to_string(),
                    _ => format!("Row {row}"),
                };
                let id = self.row_entity_id(&batch, idx);
                matches[pos]["name"] = json!(name);
                matches[pos]["id"] = json!(id);
                matches[pos]["x"] = json!(p[0]);
                matches[pos]["y"] = json!(p[1]);
                matches[pos]["z"] = json!(p[2]);
            }
        }
        // Drop unloaded matches whose vectors were null/invalid or beyond the projection cap.
        matches.retain(|m| m["loaded"] == true || !m["x"].is_null());

        let shown = matches.len();
        Ok(json!({
            "total": total,
            "shown": shown,
            "drawnMatches": drawn_matches,
            "drawnBits": encode_base64(&drawn_bits),
            "matches": matches,
            "unloadedCapped": unloaded_capped,
            "unindexed": unindexed,
        }))
    }

    /// Colours by one column: each drawn point's rank among its values (commonest first), and the
    /// commonest `LEGEND_MAX` values for the legend. The column is read once per space.
    pub async fn groups(&self, column: &str) -> Result<Value> {
        ensure!(
            self.colourable.iter().any(|c| c == column),
            "{} has no scalar column {column} to colour by",
            self.table
        );
        let cached = matches!(&*self.groups.lock().unwrap(), Some(g) if g.column == column);
        if !cached {
            let read = self.read_groups(column).await?;
            *self.groups.lock().unwrap() = Some(read);
        }
        let guard = self.groups.lock().unwrap();
        let g = guard.as_ref().unwrap();
        let shown = LEGEND_MAX.min(g.values.len());
        Ok(json!({
            "column": column,
            "values": &g.values[..shown],
            "counts": &g.counts[..shown],
            "distinct": g.values.len(),
            "ranks": self.drawn.iter().map(|&i| g.ranks[i]).collect::<Vec<_>>(),
        }))
    }

    async fn read_groups(&self, column: &str) -> Result<Groups> {
        let values = self.read_loaded_column(column).await?;
        let mut counts: HashMap<String, usize> = HashMap::new();
        let values: Vec<String> = values
            .into_iter()
            .map(|v| v.unwrap_or_else(|| "(empty)".into()))
            .collect();
        for v in &values {
            *counts.entry(v.clone()).or_default() += 1;
        }
        let mut order: Vec<(String, usize)> = counts.into_iter().collect();
        order.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let rank: HashMap<&str, u32> = order
            .iter()
            .enumerate()
            .map(|(r, (v, _))| (v.as_str(), r as u32))
            .collect();
        let ranks = values.iter().map(|v| rank[v.as_str()]).collect();
        let (values, counts) = order.into_iter().unzip();
        Ok(Groups {
            column: column.into(),
            values,
            counts,
            ranks,
        })
    }
}

fn extract_unit_vector(
    list: &FixedSizeListArray,
    values: &arrow::array::PrimitiveArray<Float32Type>,
    d: usize,
    idx: usize,
) -> Option<(Vec<f32>, f32)> {
    if !list.is_valid(idx) {
        return None;
    }
    let start = list.value_offset(idx) as usize;
    let raw = &values.values()[start..start + d];
    if values.slice(start, d).null_count() != 0 || !raw.iter().all(|v| v.is_finite()) {
        return None;
    }
    let mut unit = raw.to_vec();
    let norm = dot(&unit, &unit).sqrt();
    if norm > 0.0 {
        unit.iter_mut().for_each(|v| *v /= norm);
    }
    Some((unit, norm))
}

/// The `k` rows of `unit` (row-major, `d` per row) most similar to row `at`, most similar first.
#[cfg(test)]
fn top_k(unit: &[f32], d: usize, at: usize, k: usize) -> Vec<(usize, f32)> {
    let query = &unit[at * d..(at + 1) * d];
    top_k_query(unit, d, query, Some(at), k)
}

fn top_k_query(
    unit: &[f32],
    d: usize,
    query: &[f32],
    skip: Option<usize>,
    k: usize,
) -> Vec<(usize, f32)> {
    let mut scored: Vec<(usize, f32)> = unit
        .par_chunks(d)
        .enumerate()
        .filter(|(i, _)| Some(*i) != skip)
        .map(|(i, row)| (i, dot(row, query)))
        .collect();
    let k = k.clamp(1, MAX_K).min(scored.len());
    let order = |a: &(usize, f32), b: &(usize, f32)| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0));
    if k < scored.len() {
        scored.select_nth_unstable_by(k - 1, order);
        scored.truncate(k);
    }
    scored.sort_by(order);
    scored
}

/// Eight lanes so the compiler can vectorise the sum.
fn dot(a: &[f32], b: &[f32]) -> f32 {
    let mut lanes = [0f32; 8];
    let ((x, x_tail), (y, y_tail)) = (a.as_chunks::<8>(), b.as_chunks::<8>());
    let tail: f32 = x_tail.iter().zip(y_tail).map(|(p, q)| p * q).sum();
    for (p, q) in x.iter().zip(y) {
        for l in 0..8 {
            lanes[l] += p[l] * q[l];
        }
    }
    lanes.iter().sum::<f32>() + tail
}

struct Projection {
    coords: Vec<[f32; 3]>,
    explained: [f64; 3],
    mean: Vec<f32>,
    axes: [Vec<f32>; 3],
}

/// The rows' scores on their first three principal components, the share of variance each explains,
/// and the mean and principal axes (as `f32`) so unloaded rows can be projected on demand.
/// Uses randomized SVD: a seeded sketch, three power iterations, then the eigenvectors of a small
/// Gram matrix. The vectors are centred implicitly, so no matrix larger than n × 13 or d × 13 is
/// made besides the vectors themselves.
fn project(x: &[f32], d: usize) -> Projection {
    let n = x.len() / d;
    let width = 13.min(n).min(d);
    let mean: Vec<f64> = x
        .par_chunks(d)
        .with_min_len(256)
        .fold(
            || vec![0f64; d],
            |mut sum, row| {
                sum.iter_mut().zip(row).for_each(|(s, v)| *s += *v as f64);
                sum
            },
        )
        .reduce(|| vec![0f64; d], add)
        .into_iter()
        .map(|s| s / n as f64)
        .collect();
    let total = x.par_chunks(d).map(|r| dot(r, r) as f64).sum::<f64>()
        - n as f64 * mean.iter().map(|m| m * m).sum::<f64>();
    let mut seed = 0x9E37_79B9_7F4A_7C15u64;
    let omega = DMatrix::from_fn(d, width, |_, _| gaussian(&mut seed));
    let mut y = times(x, d, &mean, &omega);
    for _ in 0..3 {
        let q = y.qr().q();
        y = times(x, d, &mean, &transposed_times(x, d, &mean, &q));
    }
    let q = y.qr().q();
    let z = transposed_times(x, d, &mean, &q);
    let eigen = (z.transpose() * &z).symmetric_eigen();
    let mut order: Vec<usize> = (0..eigen.eigenvalues.len()).collect();
    order.sort_by(|&a, &b| eigen.eigenvalues[b].total_cmp(&eigen.eigenvalues[a]));
    let mut coords = vec![[0f32; 3]; n];
    let mut explained = [0f64; 3];
    let mut axes: [Vec<f32>; 3] = [vec![0f32; d], vec![0f32; d], vec![0f32; d]];
    for (c, &j) in order.iter().take(3).enumerate() {
        let value = eigen.eigenvalues[j].max(0.0);
        explained[c] = if total > 0.0 { value / total } else { 0.0 };
        let v_j = eigen.eigenvectors.column(j);
        let mut scores = &q * v_j * value.sqrt();
        let mut sign = 1.0f64;
        if scores.max().abs() < scores.min().abs() {
            scores = -scores;
            sign = -1.0;
        }
        if value > 0.0 {
            let axis_vec = &z * v_j * (sign / value.sqrt());
            axes[c] = axis_vec.iter().map(|v| *v as f32).collect();
        }
        coords
            .iter_mut()
            .zip(scores.iter())
            .for_each(|(p, s)| p[c] = *s as f32);
    }
    let mean_f32: Vec<f32> = mean.into_iter().map(|m| m as f32).collect();
    Projection {
        coords,
        explained,
        mean: mean_f32,
        axes,
    }
}

/// Compiles `RowCondition`s into a single Lance SQL filter expression using AND semantics.
pub fn compile_filter(
    schema: &Schema,
    allowed: &[String],
    conditions: &[RowCondition],
) -> Result<String> {
    ensure!(!conditions.is_empty(), "No conditions given");
    ensure!(conditions.len() <= 10, "At most 10 conditions are allowed");
    let mut parts = Vec::with_capacity(conditions.len());
    for c in conditions {
        ensure!(
            allowed.iter().any(|col| col == &c.field),
            "Column {} cannot be searched",
            c.field
        );
        let field = schema
            .field_with_name(&c.field)
            .map_err(|_| anyhow!("Unknown column: {}", c.field))?;
        let ident = format!("`{}`", c.field.replace('`', "``"));
        let expr = match c.operator {
            RowOperator::Null => format!("{ident} IS NULL"),
            RowOperator::Contains => {
                ensure!(
                    matches!(
                        field.data_type(),
                        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
                    ),
                    "Contains only works on text columns, not {} ({})",
                    c.field,
                    field.data_type()
                );
                let escaped = escape_like(&c.value);
                format!("{ident} ILIKE '%{escaped}%' ESCAPE '\\'")
            }
            RowOperator::Equals | RowOperator::Greater | RowOperator::Less => {
                let op = match c.operator {
                    RowOperator::Equals => "=",
                    RowOperator::Greater => ">",
                    RowOperator::Less => "<",
                    _ => unreachable!(),
                };
                let lit = format_literal(field.data_type(), &c.field, &c.value)?;
                format!("{ident} {op} {lit}")
            }
        };
        parts.push(expr);
    }
    Ok(parts.join(" AND "))
}

fn escape_like(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\'' => out.push_str("''"),
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = chunk.get(1).copied().unwrap_or(0) as usize;
        let b2 = chunk.get(2).copied().unwrap_or(0) as usize;
        out.push(TABLE[b0 >> 2] as char);
        out.push(TABLE[((b0 & 0x03) << 4) | (b1 >> 4)] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((b1 & 0x0f) << 2) | (b2 >> 6)] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[b2 & 0x3f] as char
        } else {
            '='
        });
    }
    out
}

fn format_literal(dtype: &DataType, name: &str, raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    match dtype {
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
            Ok(format!("'{}'", raw.replace('\'', "''")))
        }
        DataType::Boolean => match trimmed.to_ascii_lowercase().as_str() {
            "true" => Ok("true".into()),
            "false" => Ok("false".into()),
            _ => Err(anyhow!("{name} expects true or false, not \"{trimmed}\"")),
        },
        DataType::Int8 | DataType::Int16 | DataType::Int32 | DataType::Int64 => {
            let n = trimmed
                .parse::<i64>()
                .map_err(|_| anyhow!("{name} expects an integer, not \"{trimmed}\""))?;
            Ok(n.to_string())
        }
        DataType::UInt8 | DataType::UInt16 | DataType::UInt32 | DataType::UInt64 => {
            let n = trimmed
                .parse::<u64>()
                .map_err(|_| anyhow!("{name} expects a non-negative integer, not \"{trimmed}\""))?;
            Ok(n.to_string())
        }
        DataType::Float16 | DataType::Float32 | DataType::Float64 => {
            let n = trimmed
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite())
                .ok_or_else(|| anyhow!("{name} expects a number, not \"{trimmed}\""))?;
            let text = n.to_string();
            if text.contains(['.', 'e', 'E']) {
                Ok(text)
            } else {
                Ok(format!("{text}.0"))
            }
        }
        _ => Ok(format!("'{}'", trimmed.replace('\'', "''"))),
    }
}

/// Returns condition column names that have no Lance index type potentially applicable to their
/// operator. For `contains`, an N-gram index may still fall back to a scan when the query has no
/// usable trigram (for example short strings or punctuation), so callers should not promise index
/// acceleration for every `contains` query.
async fn find_unindexed_columns(dataset: &Dataset, conditions: &[RowCondition]) -> Vec<String> {
    let Ok(indices) = dataset.load_indices().await else {
        let mut cols: Vec<String> = conditions.iter().map(|c| c.field.clone()).collect();
        cols.dedup();
        return cols;
    };
    let ds_schema = dataset.schema();
    let mut unindexed = Vec::new();
    for c in conditions {
        if unindexed.iter().any(|name| name == &c.field) {
            continue;
        }
        let Some(field) = ds_schema.field(c.field.as_str()) else {
            unindexed.push(c.field.clone());
            continue;
        };
        let has_matching_index = indices.iter().any(|idx| {
            if !idx.fields.contains(&field.id) {
                return false;
            }
            let url = idx
                .index_details
                .as_ref()
                .map(|d| d.type_url.as_str())
                .unwrap_or("");
            match c.operator {
                RowOperator::Contains => url.ends_with("NGramIndexDetails"),
                RowOperator::Equals | RowOperator::Null => {
                    url.ends_with("BTreeIndexDetails")
                        || url.ends_with("BitmapIndexDetails")
                        || url.ends_with("ZoneMapIndexDetails")
                }
                RowOperator::Greater | RowOperator::Less => {
                    url.ends_with("BTreeIndexDetails") || url.ends_with("ZoneMapIndexDetails")
                }
            }
        });
        if !has_matching_index {
            unindexed.push(c.field.clone());
        }
    }
    unindexed
}

fn add(mut a: Vec<f64>, b: Vec<f64>) -> Vec<f64> {
    a.iter_mut().zip(b).for_each(|(p, q)| *p += q);
    a
}

/// (X − mean) · m, for m of d × w: n × w.
fn times(x: &[f32], d: usize, mean: &[f64], m: &DMatrix<f64>) -> DMatrix<f64> {
    let w = m.ncols();
    let columns: Vec<f32> = (0..w)
        .flat_map(|j| m.column(j).iter().map(|v| *v as f32).collect::<Vec<_>>())
        .collect();
    let shift: Vec<f64> = (0..w)
        .map(|j| m.column(j).iter().zip(mean).map(|(a, b)| a * b).sum())
        .collect();
    let rows: Vec<f64> = x
        .par_chunks(d)
        .flat_map_iter(|row| {
            (0..w)
                .map(|j| dot(row, &columns[j * d..(j + 1) * d]) as f64 - shift[j])
                .collect::<Vec<_>>()
        })
        .collect();
    DMatrix::from_row_slice(x.len() / d, w, &rows)
}

/// (X − mean)ᵀ · q, for q of n × w: d × w.
fn transposed_times(x: &[f32], d: usize, mean: &[f64], q: &DMatrix<f64>) -> DMatrix<f64> {
    let w = q.ncols();
    let rows: Vec<f64> = q.transpose().as_slice().to_vec(); // row-major n × w
    let sum = x
        .par_chunks(d)
        .zip(rows.par_chunks(w))
        .with_min_len(256)
        .fold(
            || vec![0f64; d * w],
            |mut acc, (row, weights)| {
                for (j, &s) in weights.iter().enumerate() {
                    acc[j * d..(j + 1) * d]
                        .iter_mut()
                        .zip(row)
                        .for_each(|(a, v)| *a += *v as f64 * s);
                }
                acc
            },
        )
        .reduce(|| vec![0f64; d * w], add);
    let weight: Vec<f64> = (0..w).map(|j| q.column(j).sum()).collect();
    DMatrix::from_fn(d, w, |t, j| sum[j * d + t] - mean[t] * weight[j])
}

/// A standard normal value from a SplitMix64 stream: the same sketch on every run.
fn gaussian(state: &mut u64) -> f64 {
    let mut next = || {
        *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = *state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
    };
    let (u, v) = (next().max(f64::MIN_POSITIVE), next());
    (-2.0 * u.ln()).sqrt() * (std::f64::consts::TAU * v).cos()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_fixed_size_float_lists_only() {
        let list =
            |t: DataType, n| DataType::FixedSizeList(Arc::new(ArrowField::new("item", t, true)), n);
        assert_eq!(dimension(&list(DataType::Float32, 768)), Some(768));
        assert_eq!(dimension(&list(DataType::Float16, 8)), Some(8));
        assert_eq!(dimension(&list(DataType::Int32, 768)), None);
        assert_eq!(dimension(&list(DataType::Float64, 2)), None, "a location");
        assert_eq!(
            dimension(&DataType::List(Arc::new(ArrowField::new(
                "item",
                DataType::Float32,
                true
            )))),
            None
        );
    }

    #[test]
    fn projection_recovers_known_components_in_order() {
        // Rows spread 3 along axis 0, 1 along axis 1 and 0.1 along axis 2 of a 6-dimension space, offset
        // from the origin so centring matters.
        let (n, d) = (400, 6);
        let mut x = vec![0f32; n * d];
        let mut state = 7u64;
        let mut first = vec![];
        for i in 0..n {
            let (a, b, c) = (
                gaussian(&mut state),
                gaussian(&mut state),
                gaussian(&mut state),
            );
            first.push(a);
            let row = &mut x[i * d..(i + 1) * d];
            row.copy_from_slice(&[
                5.0 + 3.0 * a as f32,
                1.0 * b as f32,
                0.1 * c as f32,
                2.0,
                2.0,
                2.0,
            ]);
        }
        let Projection {
            coords, explained, ..
        } = project(&x, d);
        assert!(
            explained[0] > 0.85 && explained[1] > 0.05 && explained[2] < 0.01,
            "{explained:?}"
        );
        assert!(
            (explained.iter().sum::<f64>() - 1.0).abs() < 1e-3,
            "{explained:?}"
        );
        let along: Vec<f64> = coords.iter().map(|c| c[0] as f64).collect();
        let correlation = first.iter().zip(&along).map(|(a, b)| a * b).sum::<f64>()
            / (first.iter().map(|a| a * a).sum::<f64>() * along.iter().map(|b| b * b).sum::<f64>())
                .sqrt();
        assert!(correlation.abs() > 0.99, "{correlation}");
        assert_eq!(project(&x, d).coords, coords, "deterministic");
    }

    #[test]
    fn nearest_ranks_by_cosine_and_skips_itself() {
        let unit = [1.0, 0.0, 0.0, 1.0, 0.6, 0.8, 0.8, 0.6, -1.0, 0.0];
        assert_eq!(
            top_k(&unit, 2, 0, 2)
                .iter()
                .map(|(i, _)| *i)
                .collect::<Vec<_>>(),
            vec![3, 2]
        );
        let all = top_k(&unit, 2, 0, 100);
        assert_eq!(all.len(), 4);
        assert_eq!(all[3], (4, -1.0));
    }

    #[test]
    fn spread_covers_the_whole_table() {
        assert_eq!(spread(4, 10), vec![0, 2, 5, 7]);
        assert_eq!(spread(3, 3), vec![0, 1, 2]);
    }

    #[test]
    fn compile_filter_handles_types_escaping_and_errors() {
        let schema = Schema::new(vec![
            ArrowField::new("name", DataType::Utf8, true),
            ArrowField::new("year", DataType::Int32, true),
            ArrowField::new("score", DataType::Float64, true),
            ArrowField::new("active", DataType::Boolean, true),
        ]);
        let allowed = vec![
            "name".into(),
            "year".into(),
            "score".into(),
            "active".into(),
        ];
        let cond = |field: &str, operator: RowOperator, value: &str| RowCondition {
            field: field.into(),
            operator,
            value: value.into(),
        };
        assert_eq!(
            compile_filter(
                &schema,
                &allowed,
                &[cond("name", RowOperator::Contains, r"50%_o'brien\x")]
            )
            .unwrap(),
            r"`name` ILIKE '%50\%\_o''brien\\x%' ESCAPE '\'"
        );
        assert_eq!(
            compile_filter(
                &schema,
                &allowed,
                &[
                    cond("year", RowOperator::Greater, "2020"),
                    cond("active", RowOperator::Equals, "true"),
                    cond("score", RowOperator::Less, "3"),
                ]
            )
            .unwrap(),
            "`year` > 2020 AND `active` = true AND `score` < 3.0"
        );
        assert_eq!(
            compile_filter(&schema, &allowed, &[cond("name", RowOperator::Null, "")]).unwrap(),
            "`name` IS NULL"
        );
        assert!(compile_filter(
            &schema,
            &allowed,
            &[cond("year", RowOperator::Equals, "abc")]
        )
        .is_err());
        assert!(compile_filter(
            &schema,
            &allowed,
            &[cond("year", RowOperator::Contains, "2")]
        )
        .is_err());
        assert!(compile_filter(
            &schema,
            &allowed,
            &[cond("active", RowOperator::Equals, "yes")]
        )
        .is_err());
        assert!(
            compile_filter(&schema, &allowed, &[cond("missing", RowOperator::Null, "")]).is_err()
        );
    }

    #[tokio::test]
    async fn find_and_suggest_resolve_loaded_and_unloaded_rows() {
        use arrow::array::{Int32Array, RecordBatchIterator};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("items.lance");
        let path_str = path.to_str().unwrap();
        let d = 8i32;
        let n = 12usize;
        let schema = Arc::new(Schema::new(vec![
            ArrowField::new("id", DataType::Int32, false),
            ArrowField::new("name", DataType::Utf8, true),
            ArrowField::new("tag", DataType::Utf8, true),
            ArrowField::new(
                "embedding",
                DataType::FixedSizeList(
                    Arc::new(ArrowField::new("item", DataType::Float32, false)),
                    d,
                ),
                false,
            ),
        ]));
        let names: Vec<Option<&str>> = vec![
            Some("Alice"),
            Some("Bob_1"),
            Some("50% off"),
            Some("O'Brien"),
            None,
            Some(r"a\b"),
            Some(r"a.b\c"),
            Some("ab"),
            Some("a%"),
            Some("Grace"),
            Some("Heidi"),
            Some("Ivan"),
        ];
        let mut flat = Vec::with_capacity(n * d as usize);
        for i in 0..n {
            for j in 0..d as usize {
                flat.push(if j == (i % d as usize) {
                    1.0
                } else {
                    0.1 * (i as f32)
                });
            }
        }
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int32Array::from_iter_values(0..n as i32)),
                Arc::new(StringArray::from(names)),
                Arc::new(StringArray::from_iter_values((0..n).map(|i| {
                    if i % 2 == 0 {
                        "even"
                    } else {
                        "odd"
                    }
                }))),
                Arc::new(
                    FixedSizeListArray::try_new(
                        Arc::new(ArrowField::new("item", DataType::Float32, false)),
                        d,
                        Arc::new(Float32Array::from(flat)),
                        None,
                    )
                    .unwrap(),
                ),
            ],
        )
        .unwrap();
        let reader = RecordBatchIterator::new(vec![Ok(batch)], schema);
        let dataset = Dataset::write(reader, path_str, None).await.unwrap();
        let fields: Vec<Field> = dataset
            .schema()
            .fields
            .iter()
            .map(|f| crate::values::field(&arrow::datatypes::Field::from(f)))
            .collect();
        let source = Source {
            source_id: "s1".into(),
            session_id: "sess".into(),
            name: "test".into(),
            path: path_str.into(),
            tables: vec![Table {
                name: "items".into(),
                path: path_str.into(),
                version: dataset.version().version,
                rows: Some(n),
                fields,
            }],
            mapping: None,
            workspace: Default::default(),
            diagnostic: None,
            project: None,
            published_tables: None,
            sample_scope: None,
        };
        let space = open(&source, "items", "embedding", 64).await.unwrap();

        // Escaped literal wildcard characters in `contains`
        let res = space
            .find(&[RowCondition {
                field: "name".into(),
                operator: RowOperator::Contains,
                value: "50%".into(),
            }])
            .await
            .unwrap();
        assert_eq!(res["total"], 1);
        assert_eq!(res["matches"][0]["name"], "50% off");

        // Underscore must match literally, not any single character
        let res = space
            .find(&[RowCondition {
                field: "name".into(),
                operator: RowOperator::Contains,
                value: "bob_".into(),
            }])
            .await
            .unwrap();
        assert_eq!(res["total"], 1);
        assert_eq!(res["matches"][0]["name"], "Bob_1");

        // Single quote escaping
        let res = space
            .find(&[RowCondition {
                field: "name".into(),
                operator: RowOperator::Equals,
                value: "O'Brien".into(),
            }])
            .await
            .unwrap();
        assert_eq!(res["total"], 1);

        // Literal backslash escaping (must not match "ab" or "a%")
        let res = space
            .find(&[RowCondition {
                field: "name".into(),
                operator: RowOperator::Contains,
                value: r"a\b".into(),
            }])
            .await
            .unwrap();
        assert_eq!(res["total"], 1);
        assert_eq!(res["matches"][0]["name"], r"a\b");

        let res = space
            .find(&[RowCondition {
                field: "name".into(),
                operator: RowOperator::Contains,
                value: r"a.b\c".into(),
            }])
            .await
            .unwrap();
        assert_eq!(res["total"], 1);
        assert_eq!(res["matches"][0]["name"], r"a.b\c");

        let res = space
            .find(&[RowCondition {
                field: "name".into(),
                operator: RowOperator::Contains,
                value: r"\".into(),
            }])
            .await
            .unwrap();
        assert_eq!(res["total"], 2);

        // Null check
        let res = space
            .find(&[RowCondition {
                field: "name".into(),
                operator: RowOperator::Null,
                value: "".into(),
            }])
            .await
            .unwrap();
        assert_eq!(res["total"], 1);

        // Quick-search suggestions on default name column and switched text column
        let s = space.suggest("name", "ali").await.unwrap();
        assert_eq!(s["suggestions"].as_array().unwrap().len(), 1);
        assert_eq!(s["more"], false);
        let s2 = space.suggest("tag", "even").await.unwrap();
        assert_eq!(s2["suggestions"].as_array().unwrap().len(), 6);
        assert_eq!(s2["more"], false);
    }

    #[tokio::test]
    async fn broad_match_highlights_all_drawn_rows_beyond_find_max() {
        use arrow::array::{Int32Array, RecordBatchIterator};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("many.lance");
        let path_str = path.to_str().unwrap();
        let d = 8i32;
        let n = FIND_MAX + 100; // 600 rows, exceeding FIND_MAX (500)
        let schema = Arc::new(Schema::new(vec![
            ArrowField::new("id", DataType::Int32, false),
            ArrowField::new("name", DataType::Utf8, false),
            ArrowField::new("tag", DataType::Utf8, false),
            ArrowField::new(
                "embedding",
                DataType::FixedSizeList(
                    Arc::new(ArrowField::new("item", DataType::Float32, false)),
                    d,
                ),
                false,
            ),
        ]));
        let mut flat = Vec::with_capacity(n * d as usize);
        for i in 0..n {
            for j in 0..d as usize {
                flat.push(if j == (i % d as usize) { 1.0 } else { 0.01 });
            }
        }
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int32Array::from_iter_values(0..n as i32)),
                Arc::new(StringArray::from_iter_values(
                    (0..n).map(|i| format!("item_{i}")),
                )),
                Arc::new(StringArray::from_iter_values((0..n).map(|_| "all"))),
                Arc::new(
                    FixedSizeListArray::try_new(
                        Arc::new(ArrowField::new("item", DataType::Float32, false)),
                        d,
                        Arc::new(Float32Array::from(flat)),
                        None,
                    )
                    .unwrap(),
                ),
            ],
        )
        .unwrap();
        let reader = RecordBatchIterator::new(vec![Ok(batch)], schema);
        let dataset = Dataset::write(reader, path_str, None).await.unwrap();
        let fields: Vec<Field> = dataset
            .schema()
            .fields
            .iter()
            .map(|f| crate::values::field(&arrow::datatypes::Field::from(f)))
            .collect();
        let source = Source {
            source_id: "s1".into(),
            session_id: "sess".into(),
            name: "test".into(),
            path: path_str.into(),
            tables: vec![Table {
                name: "many".into(),
                path: path_str.into(),
                version: dataset.version().version,
                rows: Some(n),
                fields,
            }],
            mapping: None,
            workspace: Default::default(),
            diagnostic: None,
            project: None,
            published_tables: None,
            sample_scope: None,
        };
        let space = open(&source, "many", "embedding", 64).await.unwrap();
        let res = space
            .find(&[RowCondition {
                field: "tag".into(),
                operator: RowOperator::Equals,
                value: "all".into(),
            }])
            .await
            .unwrap();
        assert_eq!(res["total"], n);
        assert_eq!(res["shown"], FIND_MAX);
        assert_eq!(res["drawnMatches"], n);

        // Verify base64 bitset encodes all 600 bits accurately across byte boundaries.
        let expected_bytes = vec![0xFFu8; n / 8]; // 600 is exactly 75 * 8
        assert_eq!(
            res["drawnBits"].as_str().unwrap(),
            encode_base64(&expected_bytes)
        );

        // Suggest stops early and sets more = true when > SUGGEST_MAX match.
        let s = space.suggest("name", "item_").await.unwrap();
        assert_eq!(s["suggestions"].as_array().unwrap().len(), SUGGEST_MAX);
        assert_eq!(s["more"], true);
    }
}
