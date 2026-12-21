import { describe, it, expect } from "vitest";
import {
  graphData,
  filterGraph,
  linkMidpoint,
  countSide,
  linkArrow,
  linkCurvature,
  graphBounds,
  mergeGraph,
  neighbourhoodView,
  nodeBadgeCenter,
  tableRows,
} from "./graph-data";
import { entityName, typeStyle } from "./appearance";
import type { Entity, Graph, Source } from "./types";

it("places node count badges outside small nodes", () => {
  const node = { x: 10, y: 10 };
  for (const [nodeRadius, badgeRadius] of [
    [4, 24],
    [30, 12],
  ]) {
    const centre = nodeBadgeCenter(node, nodeRadius, badgeRadius);
    const gap = Math.hypot(centre.x - node.x, centre.y - node.y);
    // Overlap is a tenth of the badge, never more, so the node stays visible.
    expect(gap).toBeCloseTo(nodeRadius + badgeRadius * 0.9, 6);
    expect(centre.x).toBeGreaterThan(node.x);
    expect(centre.y).toBeLessThan(node.y);
  }
});

it("shows a first-degree neighbourhood and lets Show all undo a chain of them", () => {
  const node = (id: string) =>
    ({
      id,
      label: "N",
      table: "n",
      key: id,
      properties: {},
      source: null,
      target: null,
    }) as Entity;
  const edge = (id: string, source: string, target: string) =>
    ({ ...node(id), source, target }) as Entity;
  const graph: Graph = {
    nodes: ["a", "b", "c", "d", "e"].map(node),
    edges: [edge("ab", "a", "b"), edge("ca", "c", "a"), edge("cd", "c", "d")],
    truncated: false,
  };
  const showAll = (v: { hiddenIds: string[]; focused: string[] }) =>
    v.hiddenIds.filter((id) => !v.focused.includes(id));
  // "e" was hidden by hand before; both directions of a relationship count.
  const first = neighbourhoodView(graph, "a", ["e"]);
  expect(first).toEqual({ hiddenIds: ["e", "d"], focused: ["d"] });
  // From "b", "d" stays hidden by the first view, so Show all must still restore it.
  const second = neighbourhoodView(graph, "b", first.hiddenIds, first.focused);
  expect(second).toEqual({ hiddenIds: ["e", "d", "c"], focused: ["d", "c"] });
  expect(showAll(second)).toEqual(["e"]);
  // Moving on to "c" shows "d" again and hides "b".
  const third = neighbourhoodView(graph, "c", second.hiddenIds, second.focused);
  expect(third).toEqual({ hiddenIds: ["e", "b"], focused: ["b"] });
  expect(showAll(third)).toEqual(["e"]);
});

it("fits complete relationship curves and self-loops rather than just their endpoint nodes", () => {
  const source = { x: 0, y: 0 },
    target = { x: 100, y: 0 };
  expect(
    graphBounds(
      [
        { ...source, radius: 10 },
        { ...target, radius: 20 },
      ],
      [{ source, target, controls: [50, 200] }],
    ),
  ).toEqual({ left: -10, right: 120, top: -20, bottom: 100 });
  expect(
    graphBounds(
      [{ ...source, radius: 10 }],
      [{ source, target: source, controls: [120, -200, 120, -200] }],
    ),
  ).toEqual({ left: -10, right: 90, top: -150, bottom: 10 });
  expect(graphBounds([{ ...target, radius: 24 }], [])).toEqual({
    left: 76,
    right: 124,
    top: -24,
    bottom: 24,
  });
  expect(graphBounds([], [])).toBeNull();
});

it("places arrow tips on the target boundary for straight, curved and looping relationships", () => {
  const a = { x: 0, y: 0 },
    b = { x: 100, y: 0 };
  const straight = linkArrow(a, b, 10)!;
  expect(straight.x).toBeCloseTo(90, 4);
  expect(straight.y).toBe(0);
  expect(straight.angle).toBe(0);
  for (const [target, controls] of [
    [b, [20, 100]],
    [a, [100, 100, 100, -100]],
  ] as const) {
    const tip = linkArrow(a, target, 24, [...controls])!;
    expect(Math.hypot(tip.x - target.x, tip.y - target.y)).toBeCloseTo(24, 4);
    expect(
      Math.cos(tip.angle) * (target.x - tip.x) +
        Math.sin(tip.angle) * (target.y - tip.y),
    ).toBeGreaterThan(0);
  }
  expect(linkArrow(a, { x: 5, y: 0 }, 10)).toBeNull();
});

describe("graph presentation contract", () => {
  const person: Entity = {
    id: "person:1",
    label: "Person",
    table: "people",
    key: "1",
    properties: { name: "Ada", external_id: "9007199254740993" },
    source: null,
    target: null,
  };
  const graph: Graph = {
    nodes: [person],
    edges: [
      {
        ...person,
        id: "knows:1",
        label: "KNOWS",
        source: person.id,
        target: person.id,
      },
    ],
    truncated: false,
  };
  const source: Source = {
    sessionId: "s",
    sourceId: "dataset",
    path: "/data",
    name: "test",
    tables: [],
    mapping: {
      version: 1,
      nodes: [{ label: "Person", table: "people", key: "id", display: "name" }],
      edges: [],
    },
    workspace: { revision: 0, mapping: null, appearance: {} },
    diagnostic: null,
  };
  it("keeps force-layout mutation away from query and inspection records", () => {
    const data = graphData(graph, { "person:1": { x: 12, y: 24 } });
    data.nodes[0].properties.name = "Mutated";
    data.links[0].source = "changed";
    expect(person.properties.name).toBe("Ada");
    expect(graph.edges[0].source).toBe("person:1");
    expect(data.nodes[0].fx).toBe(12);
  });
  it("keeps positions when expansion adds nodes without pinning unmoved nodes", () => {
    const next = graphData(
      { ...graph, nodes: [...graph.nodes, { ...person, id: "person:2" }] },
      {},
      { "person:1": { x: 12, y: 24 } },
    );
    expect(next.nodes[0]).toMatchObject({ x: 12, y: 24 });
    expect(next.nodes[0]).not.toHaveProperty("fx");
    expect(next.nodes[1]).not.toHaveProperty("x");
  });
  it("merges expanded paths by identity within the cap and keeps only complete edges", () => {
    const second = { ...person, id: "person:2" };
    const third = { ...person, id: "person:3" };
    const firstEdge = { ...graph.edges[0], id: "knows:2", target: second.id };
    const missingEdge = { ...graph.edges[0], id: "knows:3", target: third.id };
    const merged = mergeGraph(
      graph,
      {
        nodes: [person, second, third],
        edges: [graph.edges[0], firstEdge, missingEdge],
        truncated: false,
      },
      2,
    );
    expect(merged.nodes.map((node) => node.id)).toEqual([person.id, second.id]);
    expect(merged.edges.map((edge) => edge.id)).toEqual(["knows:1", "knows:2"]);
    expect(merged.truncated).toBe(true);
    expect(graph.nodes).toHaveLength(1);
    const lowered = mergeGraph(
      { ...graph, nodes: [person, second, third], edges: [missingEdge] },
      { nodes: [], edges: [], truncated: false },
      2,
    );
    expect(lowered.nodes).toHaveLength(2);
    expect(lowered.edges).toHaveLength(0);
    expect(lowered.truncated).toBe(true);
  });
  it("keeps filtered graphs free of dangling endpoints", () => {
    expect(filterGraph(graph, ["Person"]).edges).toHaveLength(0);
    expect(filterGraph(graph, ["KNOWS"]).nodes).toHaveLength(1);
    expect(filterGraph(graph, ["KNOWS"]).edges).toHaveLength(0);
    expect(graph.edges).toHaveLength(1);
  });
  it("resolves the same type appearance and exact label values across views", () => {
    expect(entityName(person, source)).toBe("Ada");
    const changed = {
      ...source,
      workspace: {
        ...source.workspace,
        appearance: {
          Person: {
            icon: "flask",
            color: "#80b5ff",
            size: 21,
            display: "external_id",
          },
        },
      },
    };
    expect(typeStyle(changed, "Person").size).toBe(21);
    expect(entityName(person, changed)).toBe("9007199254740993");
    expect(entityName({ ...person, properties: {} }, source)).toBe("Person 1");
  });
  it("caps visible nodes after filtering without leaving dangling edges or mutating results", () => {
    const many = {
      ...graph,
      nodes: Array.from({ length: 5001 }, (_, i) => ({
        ...person,
        id: `p:${i}`,
      })),
      edges: [{ ...graph.edges[0], source: "p:0", target: "p:5000" }],
    };
    expect(filterGraph(many, []).nodes).toHaveLength(500);
    const limited = filterGraph(many, [], 5000);
    expect(limited.nodes).toHaveLength(5000);
    expect(limited.edges).toHaveLength(0);
    expect(limited.truncated).toBe(true);
    expect(filterGraph(many, ["Person"], 5000).nodes).toHaveLength(0);
    expect(many.nodes).toHaveLength(5001);
  });
  it("anchors relationship counts on straight, curved and self-loop links", () => {
    const start = { x: 0, y: 0 },
      end = { x: 8, y: 0 };
    expect(linkMidpoint(start, end)).toEqual({ x: 4, y: 0 });
    expect(linkMidpoint(start, end, [4, 8])).toEqual({ x: 4, y: 4 });
    expect(linkMidpoint(start, start, [8, 8, -8, 8])).toEqual({ x: 0, y: 6 });
  });
  it("centres relationship counts below their label, or beside it on steep links", () => {
    const start = { x: 0, y: 0 },
      below = { x: 0, y: 1 },
      right = { x: 1, y: 0 };
    expect(countSide(start, { x: 8, y: 0 })).toEqual(below);
    expect(countSide({ x: 8, y: 0 }, start)).toEqual(below);
    // Both diagonals get the same side, whichever way they slope.
    expect(countSide(start, { x: -8, y: -8 })).toEqual(below);
    expect(countSide(start, { x: -8, y: 3 })).toEqual(below);
    expect(countSide(start, { x: 0, y: 8 })).toEqual(right);
    expect(countSide(start, { x: 2, y: -8 })).toEqual(right);
    // A self-loop's label sits at its apex, where the loop runs across.
    expect(countSide(start, start, [8, -8, -8, -8])).toEqual(below);
  });
});

describe("linkCurvature", () => {
  const edge = { selfLoop: false, schema: false, parallelIndex: 0 };
  it("draws a single relationship between two nodes straight", () => {
    expect(linkCurvature({ ...edge, sameRow: false })).toBe(0);
  });
  it("bends later relationships between the same two nodes apart", () => {
    expect(
      linkCurvature({ ...edge, parallelIndex: 1, sameRow: false }),
    ).toBeGreaterThan(linkCurvature({ ...edge, sameRow: false }));
  });
  it("bends same-row edges so A→C doesn't run over A→B and B→C in Sequence layout", () => {
    expect(linkCurvature({ ...edge, sameRow: true })).toBeGreaterThan(0);
  });
  it("keeps self-loops visible", () => {
    expect(linkCurvature({ ...edge, selfLoop: true, sameRow: false })).toBe(
      0.5,
    );
    expect(
      linkCurvature({
        ...edge,
        selfLoop: true,
        schema: true,
        parallelIndex: 1,
        sameRow: false,
      }),
    ).toBe(2);
  });
});

it("keeps only matching relationships in a table even when their endpoints stay", () => {
  const entity = (
    id: string,
    label: string,
    properties: Entity["properties"],
    ends: [string, string] | null = null,
  ): Entity => ({
    id,
    label,
    table: label.toLowerCase(),
    key: id,
    properties,
    source: ends?.[0] ?? null,
    target: ends?.[1] ?? null,
  });
  const graph: Graph = {
    nodes: [
      entity("a", "Person", { age: 30 }),
      entity("b", "Person", { age: 50 }),
    ],
    edges: [
      entity("old", "KNOWS", { since: 2001 }, ["a", "b"]),
      entity("new", "KNOWS", { since: 2024 }, ["a", "b"]),
      entity("owns", "OWNS", {}, ["a", "b"]),
    ],
    truncated: false,
  };
  const rules = [
    { field: "since", operator: "greater" as const, value: "2020" },
  ];
  const visible = filterGraph(graph, [], 500, "", [], rules);
  // The graph keeps every relationship between the retained endpoints.
  expect(visible.edges.map((e) => e.id)).toEqual(["old", "new", "owns"]);
  // A table row with the filtered property must match it; rows without it stay.
  expect(tableRows(visible.edges, rules).map((e) => e.id)).toEqual([
    "new",
    "owns",
  ]);
  expect(tableRows(visible.nodes, rules).map((e) => e.id)).toEqual(["a", "b"]);
  // Find works the same way: the graph keeps both parallel KNOWS, the table only the match.
  const found = filterGraph(graph, [], 500, "2024");
  expect(found.edges.map((e) => e.id)).toEqual(["old", "new", "owns"]);
  expect(tableRows(found.edges, [], "2024").map((e) => e.id)).toEqual(["new"]);
  // Decimals that round to the same float still compare exactly.
  const precise = {
    ...graph,
    nodes: [entity("p", "Person", { score: "9007199254740992.01" })],
    edges: [],
  };
  const above = [
    { field: "score", operator: "greater" as const, value: "9007199254740992" },
  ];
  expect(
    tableRows(filterGraph(precise, [], 500, "", [], above).nodes, above).map(
      (e) => e.id,
    ),
  ).toEqual(["p"]);
});

it("prioritizes incoming nodes and edges when the stage is already at nodeLimit", () => {
  const node = (id: string): Entity => ({
    id,
    label: "Scholar",
    table: "Scholar",
    key: id,
    properties: {},
    source: null,
    target: null,
  });
  const edge = (id: string, source: string, target: string): Entity => ({
    id,
    label: "MENTORED",
    table: "MENTORED",
    key: id,
    properties: {},
    source,
    target,
  });
  const current: Graph = {
    nodes: [node("old-1"), node("old-2"), node("old-3")],
    edges: [edge("e-old", "old-1", "old-2")],
    truncated: false,
  };
  const incoming: Graph = {
    nodes: [node("bohr"), node("heisenberg")],
    edges: [edge("e-bohr", "bohr", "heisenberg")],
    truncated: true,
  };

  // Default behavior preserves existing nodes up to the limit.
  const defaultMerged = mergeGraph(current, incoming, 3);
  expect(defaultMerged.nodes.map((n) => n.id)).toEqual([
    "old-1",
    "old-2",
    "old-3",
  ]);
  expect(defaultMerged.edges).toEqual(current.edges);
  expect(defaultMerged.truncated).toBe(true);

  // Prioritizing incoming keeps the requested node and its neighbours visible.
  const focused = mergeGraph(current, incoming, 3, true);
  expect(focused.nodes.map((n) => n.id)).toEqual([
    "bohr",
    "heisenberg",
    "old-1",
  ]);
  expect(focused.edges.map((e) => e.id)).toEqual(["e-bohr"]);
  expect(focused.truncated).toBe(true);

  const view = neighbourhoodView(focused, "bohr", []);
  const visible = filterGraph(focused, [], 3, "", view.hiddenIds);
  expect(visible.nodes.map((n) => n.id)).toEqual(["bohr", "heisenberg"]);
  expect(visible.edges.map((e) => e.id)).toEqual(["e-bohr"]);
});
