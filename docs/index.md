---
title: Home
---

<div class="dp-hero">
  <img src="assets/brand/logo-light.svg#only-light" alt="DataProbe logo">
  <img src="assets/brand/logo-dark.svg#only-dark" alt="DataProbe logo">
  <div>
    <h1 class="dp-hero__wordmark">DataProbe</h1>
    <div class="dp-hero__tagline">An interactive visualization tool for Lance datasets.</div>
  </div>
</div>

!!! tip "Built on lance-csr"

    Explore high-dimensional data and connected entities in [lance-csr](https://lance-csr.hdclabs.ai/) through an intuitive visual interface.

**DataProbe** is a native application for interactively exploring high-dimensional data and connected entities
stored in [Lance](https://lance.org/) tables. It runs read-only openCypher queries on
[lance-csr](https://lance-csr.hdclabs.ai/), the same embedded Rust engine you use from Python, Rust, and
Node.js, so any query you build visually carries straight over to the code underneath.

<figure class="dp-shot" markdown>
![DataProbe Explore graph workspace showing nodes, relationships, and the Properties inspector](assets/screenshots/explore-graph.png)
<figcaption>Exploring a mapped Lance graph with the interactive canvas, grouped nodes, property inspector, and Cypher editor.</figcaption>
</figure>

## Start exploring

[Install DataProbe](install-dataprobe.md){ .md-button .md-button--primary }

<div class="grid cards" markdown>

-   :material-rocket-launch: **Getting started**

    ---

    Launch DataProbe, open the built-in demo, point it at your own Lance tables, and review a graph mapping.

    [:octicons-arrow-right-24: Getting started](getting-started.md)

-   :material-sitemap: **Schema and appearance**

    ---

    Inspect your schema as a graph or table diagram, customize icons, colors, and labels, and save projects.

    [:octicons-arrow-right-24: Schema and appearance](schema-and-appearance.md)

-   :material-graph: **Exploring the graph**

    ---

    Navigate the canvas, expand neighbours with the action ring, switch layouts, and group related nodes.

    [:octicons-arrow-right-24: Exploring the graph](exploring-the-graph.md)

-   :material-code-braces: **Querying**

    ---

    Build multi-hop patterns in Query Builder, write read-only Cypher with autocomplete, and reuse saved queries.

    [:octicons-arrow-right-24: Querying](querying.md)

-   :material-scatter-plot: **Embeddings and hypervectors**

    ---

    Explore local clusters in 2D/3D PCA projections, run exact cosine neighbour search, and jump straight to the graph.

    [:octicons-arrow-right-24: Embeddings and hypervectors](embeddings-and-hypervectors.md)

</div>

## How DataProbe works

DataProbe opens local `.lance` directories directly on your machine. You tell it which tables represent nodes
and which represent relationships, and it builds an in-memory graph view on top of `lance-csr` with no
database server to run and no copies of your data to manage.

```mermaid
flowchart LR
    L["Local .lance tables"] --> M["Graph mapping<br/>(nodes &amp; relationships)"]
    M --> E["lance-csr engine<br/>(read-only Cypher)"]
    E --> V["DataProbe workspace<br/>Schema · Graph · Embeddings"]
```

!!! info "Read-only by design"

    DataProbe never modifies your Lance tables, schemas, or files. Mappings, node styles, saved queries,
    and projects are stored separately in DataProbe's local workspace directory.

[:fontawesome-brands-github: GitHub](https://github.com/hyperdimensionalcomputingai/DataProbe){ .md-button }
[:material-lightning-bolt: lance-csr docs](https://lance-csr.hdclabs.ai/){ .md-button }
