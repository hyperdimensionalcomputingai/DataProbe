# Embeddings and hypervectors

A graph shows the explicit relationships already present in your data, such as who knows whom or which vehicle
a person owns. **Vector embeddings** (from text, image, or multimodal models) and **hypervectors** (high-dimensional
vectors that encode structured records and their attributes) capture a different kind of structure: **similarity
and local clusters** across records that may not share a direct edge.

Even though we cannot visualize a 768-dimension or 10,000-dimension space directly, projecting unit-length
vectors onto their **first three principal components (PCA)** often reveals clear clusters, sub-groups, and
outliers in 2D and 3D. DataProbe computes that projection on the fly in Rust using randomized SVD, while
always ranking nearest neighbours by **exact cosine similarity on the full, unprojected vectors**.

## What columns DataProbe detects

DataProbe automatically detects any column whose Arrow type is a fixed-size list of at least 8 floats
(`FixedSizeList<Float16 | Float32 | Float64>` with dimension ≥ 8), such as `FixedSizeList(768 x Float32)`
or `FixedSizeList(10000 x Float32)`. Shorter float lists are skipped so 2D/3D coordinates are not mistaken for
embeddings.

- The **Embeddings** badge in the left sidebar counts every detected vector column across your dataset.
- The viewer works even on a raw `.lance` table before you configure a graph mapping.
- After adding a vector column to a table, click **Refresh source** on the Schema page so DataProbe picks it
  up.

## Explore in 2D and 3D

Open **Embeddings** from the left sidebar to project a vector column and explore its structure:

1. **Pick a column:** Use **Column** in the toolbar if your dataset contains more than one vector column.
2. **Colour by metadata:** Pick any scalar column (string, integer, boolean, or date) in **Colour by** to
   check whether high-dimensional clusters align with real attributes (for example, `affiliation` in the
   built-in `demo` dataset). Changing the colour column never reprojects the space.
3. **Inspect a point and its neighbours:** Click any point to highlight it and its closest matches while
   fading the rest of the cloud. The right-hand panel shows vector statistics (**Length**, **Positive share**,
   **Projected** coordinates, and **First values**) along with the **Nearest by cosine** list.
4. **Adjust K or jump to the graph:** Change **K** (`1` to `100`, default `10`) to widen or narrow the exact
   cosine search. Click any neighbour to focus on it, or for a mapped node table click **Properties** or
   **Show in graph** to inspect that node on the graph canvas. Clicking a point on the plot also opens a ring
   around it with **Explore graph**. Both open the graph on that node and its direct neighbours; choose
   **Show all** there to bring back the rest of the loaded graph.

<figure class="dp-shot" markdown>
![DataProbe Embeddings 2D view projecting people.embedding colored by affiliation with Mary Jackson selected and Nearest by cosine listed on the right](assets/screenshots/embeddings.png)
<figcaption>2D PCA projection of <code>people.embedding</code> in the research demo, coloured by <code>affiliation</code>, with exact full-vector cosine nearest neighbours for Mary Jackson on the right.</figcaption>
</figure>

Click **3D** in the toolbar to switch to the interactive 3D orbit view. Drag to rotate the cloud around all
three principal components, scroll to zoom, and right-drag to pan. The buttons at the bottom right of the plot fit
the points in view and zoom in or out, in both 2D and 3D.

<figure class="dp-shot" markdown>
![DataProbe Embeddings 3D view projecting people.embedding in 3D orbit mode with perspective depth and cosine nearest neighbours for Mary Jackson](assets/screenshots/embeddings-3d.png)
<figcaption>3D PCA projection of the same <code>people.embedding</code> vectors, revealing separation along the third principal component while keeping cosine nearest neighbours in sync.</figcaption>
</figure>

!!! tip "Reading the status line"

    The status line under the toolbar reports how many rows were loaded, the vector dimension, and the
    percentage of variance explained by the first three principal components. Because PCA runs on unit-length
    vectors, nearby points in the projection align with high cosine similarity, while the **Nearest by
    cosine** panel always gives exact rankings in the original full-dimensional space.

## Memory budget and large tables

Projections are computed on demand and held in memory for the current session only. They are never written
back to your Lance tables or project configuration.

- **Embedding memory budget:** Set in **Settings → Embedding memory** (default `512 MiB`, adjustable from
  `64 MiB` to `64 GiB`). At the default `512 MiB`, DataProbe loads roughly 174,000 rows of 768-dimension
  vectors or 13,000 rows of 10,000-dimension hypervectors.
- **Even sampling:** If a table exceeds the budget, DataProbe samples evenly across the whole table rather
  than reading only the first rows, and searches cosine neighbours across all loaded rows.
- **Smooth rendering:** At most `25,000` points are drawn at once so pan, zoom, and 3D rotation stay fluid.
  Whenever you select a point, both it and all of its nearest neighbours are always drawn even if the display
  stride skipped them.
