import { matchesProperty, type PropertyRule } from "./exploration";
import type { Entity, Graph } from "./types";

/**
 * Hide every node more than one relationship from `id`. `focused` is what an
 * open neighbourhood view already hid; it carries over so Show all restores
 * the whole chain, while records hidden some other way stay hidden.
 */
export function neighbourhoodView(
  graph: Graph,
  id: string,
  hiddenIds: string[],
  focused: string[] = [],
): { hiddenIds: string[]; focused: string[] } {
  const keep = new Set([id]);
  for (const edge of graph.edges) {
    if (edge.source === id && edge.target) keep.add(edge.target);
    if (edge.target === id && edge.source) keep.add(edge.source);
  }
  const hidden = new Set(hiddenIds),
    added = graph.nodes
      .map((n) => n.id)
      .filter((n) => !keep.has(n) && !hidden.has(n));
  return {
    hiddenIds: [...hiddenIds.filter((n) => !keep.has(n)), ...added],
    focused: [...focused.filter((n) => !keep.has(n)), ...added],
  };
}

/** What Find in loaded records searches: type, key and properties. */
function searchText(record: Entity): string {
  return JSON.stringify([
    record.label,
    record.key,
    record.properties,
  ]).toLocaleLowerCase();
}

/** Hiding a type also hides incident edges, preserving a valid displayed graph. */
export function filterGraph(
  graph: Graph,
  hidden: string[],
  limit = 500,
  search = "",
  hiddenIds: string[] = [],
  propertyRules: PropertyRule[] = [],
): Graph {
  const excluded = new Set(hidden);
  const removed = new Set(hiddenIds),
    term = search.toLocaleLowerCase();
  const matches = (record: Entity) =>
    searchText(record).includes(term) &&
    propertyRules.every((rule) => matchesProperty(record, rule));
  const matchedEdges = graph.edges.filter(
    (e) => !excluded.has(e.label) && !removed.has(e.id) && matches(e),
  );
  const endpoints = new Set(matchedEdges.flatMap((e) => [e.source, e.target]));
  const candidates = graph.nodes.filter(
    (node) =>
      !excluded.has(node.label) &&
      !removed.has(node.id) &&
      ((!term && !propertyRules.length) ||
        matches(node) ||
        endpoints.has(node.id)),
  );
  const nodes = candidates.slice(0, limit);
  const ids = new Set(nodes.map((node) => node.id));
  return {
    ...graph,
    nodes,
    truncated: graph.truncated || nodes.length < candidates.length,
    edges: graph.edges.filter(
      (edge) =>
        !excluded.has(edge.label) &&
        !removed.has(edge.id) &&
        ids.has(edge.source!) &&
        ids.has(edge.target!),
    ),
  };
}

/**
 * Table rows for the shared Find text and property conditions. `filterGraph` keeps every
 * relationship between retained nodes so the drawing stays connected; a table row must contain
 * the Find text itself, and must match each condition on a property it has. Rows without the
 * property stay, as they do in the graph.
 */
export function tableRows(
  entities: Entity[],
  propertyRules: PropertyRule[],
  search = "",
): Entity[] {
  const term = search.toLocaleLowerCase();
  return entities.filter(
    (entity) =>
      (!term || searchText(entity).includes(term)) &&
      propertyRules.every(
        (rule) =>
          !(rule.field in entity.properties) || matchesProperty(entity, rule),
      ),
  );
}

/** Badge centre on the node's upper-right diagonal, overlapping the rim by a tenth of the badge so it stays attached without covering the node. */
export function nodeBadgeCenter(
  node: { x: number; y: number },
  nodeRadius: number,
  badgeRadius: number,
) {
  const offset = (nodeRadius + badgeRadius * 0.9) * Math.SQRT1_2;
  return { x: node.x + offset, y: node.y - offset };
}

/**
 * How far a relationship bends. The first one between two nodes is straight and later
 * ones, in either direction, curve apart. Fixed layouts line nodes up in rows, so an edge
 * between two nodes in the same row bends: straight, it would run through the nodes and
 * relationships between them.
 */
export function linkCurvature({
  selfLoop,
  schema,
  parallelIndex,
  sameRow,
}: {
  selfLoop: boolean;
  schema: boolean;
  parallelIndex: number;
  sameRow: boolean;
}) {
  if (selfLoop) return schema ? 1.5 + 0.5 * parallelIndex : 0.5;
  return (sameRow ? 0.12 : 0) + 0.3 * parallelIndex;
}

/** The curvature whose self-loop reaches `distance` from the node's centre. */
export function loopCurvature(distance: number) {
  // force-graph puts a loop's two control points 70 units per unit of curvature from the
  // centre, at right angles, so its far point is 3/8 of that along each axis.
  return distance / (70 * 0.375 * Math.SQRT2);
}

/** Follow the renderer's quadratic/cubic curve so relationship badges sit on the link. */
export function linkMidpoint(
  a: { x: number; y: number },
  b: { x: number; y: number },
  controls?: number[] | null,
) {
  return linkPoint(a, b, controls, 0.5);
}

/** A unit vector across the link at its midpoint, for placing text beside it.
 * It points down the screen, or away from the node for a self-loop. */
export function linkNormal(
  a: { x: number; y: number },
  b: { x: number; y: number },
  controls?: number[] | null,
) {
  const unit = (x: number, y: number) => {
    const length = Math.hypot(x, y);
    return length ? { x: x / length, y: y / length } : { x: 0, y: 1 };
  };
  if (a.x === b.x && a.y === b.y) {
    const mid = linkPoint(a, b, controls, 0.5);
    return unit(mid.x - a.x, mid.y - a.y);
  }
  const p = linkPoint(a, b, controls, 0.45),
    q = linkPoint(a, b, controls, 0.55);
  const n = unit(p.y - q.y, q.x - p.x);
  return n.y < 0 || (n.y === 0 && n.x < 0) ? { x: -n.x, y: -n.y } : n;
}

function linkPoint(
  a: { x: number; y: number },
  b: { x: number; y: number },
  controls: number[] | null | undefined,
  t: number,
) {
  const u = 1 - t;
  if (controls?.length === 4)
    return {
      x:
        u ** 3 * a.x +
        3 * u * u * t * controls[0] +
        3 * u * t * t * controls[2] +
        t ** 3 * b.x,
      y:
        u ** 3 * a.y +
        3 * u * u * t * controls[1] +
        3 * u * t * t * controls[3] +
        t ** 3 * b.y,
    };
  if (controls?.length === 2)
    return {
      x: u * u * a.x + 2 * u * t * controls[0] + t * t * b.x,
      y: u * u * a.y + 2 * u * t * controls[1] + t * t * b.y,
    };
  return { x: u * a.x + t * b.x, y: u * a.y + t * b.y };
}

/** Find the curve's final entry into the visible target circle, including self-loops. */
export function linkArrow(
  a: { x: number; y: number },
  b: { x: number; y: number },
  radius: number,
  controls?: number[] | null,
) {
  const outside = (t: number) => {
    const p = linkPoint(a, b, controls, t);
    return Math.hypot(p.x - b.x, p.y - b.y) > radius;
  };
  for (let i = 99; i >= 0; i--) {
    let lo = i / 100,
      hi = (i + 1) / 100;
    if (!outside(lo)) continue;
    for (let j = 0; j < 16; j++) {
      const mid = (lo + hi) / 2;
      if (outside(mid)) lo = mid;
      else hi = mid;
    }
    const head = linkPoint(a, b, controls, (lo + hi) / 2);
    const prior = linkPoint(a, b, controls, Math.max(0, lo - 0.0001));
    return { ...head, angle: Math.atan2(head.y - prior.y, head.x - prior.x) };
  }
  return null;
}

/** Include curved relationships and self-loops in the visible graph bounds. */
export function graphBounds(
  nodes: { x: number; y: number; radius: number }[],
  links: {
    source: { x?: number; y?: number };
    target: { x?: number; y?: number };
    controls?: number[] | null;
  }[],
) {
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  const include = (x: number, y: number, radius = 0) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    left = Math.min(left, x - radius);
    right = Math.max(right, x + radius);
    top = Math.min(top, y - radius);
    bottom = Math.max(bottom, y + radius);
  };
  for (const node of nodes) include(node.x, node.y, node.radius);
  for (const { source, target, controls } of links) {
    if (
      source.x === undefined ||
      source.y === undefined ||
      target.x === undefined ||
      target.y === undefined
    )
      continue;
    for (let i = 0; i <= 64; i++) {
      const point = linkPoint(
        { x: source.x, y: source.y },
        { x: target.x, y: target.y },
        controls,
        i / 64,
      );
      include(point.x, point.y);
    }
  }
  return left === Infinity ? null : { left, right, top, bottom };
}

/** ForceGraph mutates nodes and links; result records remain immutable. */
export function graphData(
  graph: Graph,
  positions: Record<string, { x: number; y: number }>,
  previous: Record<string, { x: number; y: number }> = {},
) {
  return {
    nodes: graph.nodes.map((node) => ({
      ...node,
      ...(previous[node.id] ?? {}),
      ...(positions[node.id]
        ? {
            ...positions[node.id],
            fx: positions[node.id].x,
            fy: positions[node.id].y,
          }
        : {}),
      properties: { ...node.properties },
    })),
    links: graph.edges.map((edge) => ({
      id: edge.id,
      source: edge.source!,
      target: edge.target!,
      entity: edge,
    })),
  };
}

/** Merge expansion results by identity, keeping complete relationships within the visible cap. */
export function mergeGraph(
  current: Graph,
  incoming: Graph,
  limit: number,
): Graph {
  const nodes = new Map(
    current.nodes.slice(0, limit).map((node) => [node.id, node]),
  );
  for (const node of incoming.nodes) {
    if (!nodes.has(node.id) && nodes.size < limit) nodes.set(node.id, node);
  }
  const edges = new Map(
    current.edges
      .filter(
        (edge) => nodes.has(edge.source ?? "") && nodes.has(edge.target ?? ""),
      )
      .slice(0, limit * 2)
      .map((edge) => [edge.id, edge]),
  );
  for (const edge of incoming.edges) {
    if (
      !edges.has(edge.id) &&
      edges.size < limit * 2 &&
      nodes.has(edge.source ?? "") &&
      nodes.has(edge.target ?? "")
    )
      edges.set(edge.id, edge);
  }
  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    truncated:
      current.truncated ||
      incoming.truncated ||
      nodes.size <
        new Set([...current.nodes, ...incoming.nodes].map((n) => n.id)).size ||
      edges.size <
        new Set([...current.edges, ...incoming.edges].map((e) => e.id)).size,
  };
}
