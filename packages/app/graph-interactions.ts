import type { Entity, Graph, Source } from "./types";
export interface GroupRule {
  id: string;
  label: string;
  property: string;
  value: string;
  /** A group made from a selection holds a fixed list of node IDs instead of a property rule. */
  ids?: string[];
}
export interface VirtualProperty {
  id: string;
  label: string;
  name: string;
  expression: string;
}
export interface VisualSettings {
  version: 1;
  groups: GroupRule[];
  properties: VirtualProperty[];
}
export const emptyVisual = (): VisualSettings => ({
  version: 1,
  groups: [],
  properties: [],
});
export type ViewEntity = Entity & {
  group?: { id: string; members: string[]; expanded: boolean };
  memberEdges?: string[];
};
/**
 * A group made from a selection goes first, so it takes its nodes from earlier groups (first match
 * wins in groupedGraph). The most common type among its nodes gives it its icon and colour.
 */
export function addSelectionGroup(
  groups: GroupRule[],
  nodes: Entity[],
  ids: string[],
  id: string,
): GroupRule[] {
  const chosen = new Set(ids),
    labels = new Map<string, number>();
  for (const n of nodes)
    if (chosen.has(n.id)) labels.set(n.label, (labels.get(n.label) || 0) + 1);
  const label = [...labels].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!label) return groups;
  return [
    {
      id,
      label,
      property: "selection",
      value: `Selection ${groups.length + 1}`,
      ids,
    },
    ...groups,
  ];
}
/** Group projection retains the original graph; synthetic identities never reach storage or inspect RPCs. */
export function groupedGraph(
  graph: Graph,
  rules: GroupRule[],
  expanded: string[],
): Graph {
  const membership = new Map<string, string>(),
    groups: ViewEntity[] = [];
  for (const rule of rules) {
    const fixed = rule.ids && new Set(rule.ids);
    const members = graph.nodes
      .filter(
        (n) =>
          !membership.has(n.id) &&
          (fixed
            ? fixed.has(n.id)
            : n.label === rule.label &&
              String(n.properties[rule.property]) === rule.value),
      )
      .map((n) => n.id);
    if (!members.length) continue;
    const id = "__view_group:" + rule.id;
    members.forEach((n) => membership.set(n, id));
    groups.push({
      id,
      label: rule.label,
      key: rule.value,
      table: "",
      source: null,
      target: null,
      properties: { [rule.property]: rule.value, count: members.length },
      schemaCount: members.length,
      group: { id: rule.id, members, expanded: expanded.includes(rule.id) },
    });
  }
  const collapsed = new Set(
    groups.filter((n) => !n.group!.expanded).map((n) => n.id),
  );
  const nodes: ViewEntity[] = [
    ...groups,
    ...graph.nodes.filter((n) => !collapsed.has(membership.get(n.id) || "")),
  ];
  const edges = new Map<string, ViewEntity>();
  for (const edge of graph.edges) {
    const source = collapsed.has(membership.get(edge.source!) || "")
      ? membership.get(edge.source!)!
      : edge.source!;
    const target = collapsed.has(membership.get(edge.target!) || "")
      ? membership.get(edge.target!)!
      : edge.target!;
    if (source === target && collapsed.has(source)) continue;
    if (source === edge.source && target === edge.target) {
      edges.set(edge.id, edge);
      continue;
    }
    const id = JSON.stringify(["__view_edge", edge.label, source, target]);
    const prior = edges.get(id);
    if (prior) {
      prior.memberEdges!.push(edge.id);
      prior.properties.count = prior.memberEdges!.length;
    } else
      edges.set(id, {
        ...edge,
        id,
        source,
        target,
        properties: { count: 1 },
        memberEdges: [edge.id],
      });
  }
  return { ...graph, nodes, edges: [...edges.values()] };
}
export function groupRadius(count: number) {
  return Math.max(110, Math.sqrt(count) * 42);
}
export function memberOffset(index: number, count: number) {
  // Leave room for the maximum supported node radius (24) and its border.
  const angle = index * 2.399963229728653,
    radius = Math.sqrt((index + 0.5) / count) * (groupRadius(count) - 26);
  return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
}
type PositionedGroupNode = Pick<ViewEntity, "id" | "group"> & {
  x?: number;
  y?: number;
  fx?: number | null;
  fy?: number | null;
};
/** Expanded membership is a layout constraint, independent of user-saved pins. */
export function positionGroupMembers(nodes: PositionedGroupNode[]) {
  const groups = nodes.filter((n) => n.group?.expanded);
  if (!groups.length) return;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const group of groups) {
    const members = group.group!.members;
    members.forEach((id, index) => {
      const child = byId.get(id);
      if (!child) return;
      const offset = memberOffset(index, members.length),
        x = (group.x ?? 0) + offset.x,
        y = (group.y ?? 0) + offset.y;
      Object.assign(child, { x, y, fx: x, fy: y });
    });
  }
}
/** A right-click on a node that is already selected keeps the whole selection, so ring actions match the toolbar. */
export function contextSelection(ids: string[], selectedIds: string[]) {
  return ids.every((id) => selectedIds.includes(id)) ? selectedIds : ids;
}
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export function inRect(p: { x: number; y: number }, r: Rect) {
  return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
}
/** Liang–Barsky clipping includes relationships crossing a selection even when neither endpoint is inside. */
export function segmentInRect(
  a: { x: number; y: number },
  b: { x: number; y: number },
  r: Rect,
) {
  let lo = 0,
    hi = 1;
  const dx = b.x - a.x,
    dy = b.y - a.y;
  for (const [p, q] of [
    [-dx, a.x - r.left],
    [dx, r.right - a.x],
    [-dy, a.y - r.top],
    [dy, r.bottom - a.y],
  ]) {
    if (!p) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) lo = Math.max(lo, t);
    else hi = Math.min(hi, t);
    if (lo > hi) return false;
  }
  return true;
}
export interface ExpansionAdded {
  nodes: string[];
  edges: string[];
}
/** Collapse removes only introduced records; other expansions and original records remain protected. */
export function collapseAdded(
  graph: Graph,
  added: ExpansionAdded,
  others: ExpansionAdded[],
): Graph {
  const protectedNodes = new Set(others.flatMap((x) => x.nodes)),
    protectedEdges = new Set(others.flatMap((x) => x.edges));
  const removeEdges = new Set(
    added.edges.filter((id) => !protectedEdges.has(id)),
  );
  const edges = graph.edges.filter((e) => !removeEdges.has(e.id));
  const incident = new Set(edges.flatMap((e) => [e.source!, e.target!]));
  const removeNodes = new Set(
    added.nodes.filter((id) => !protectedNodes.has(id) && !incident.has(id)),
  );
  return {
    ...graph,
    nodes: graph.nodes.filter((n) => !removeNodes.has(n.id)),
    edges: edges.filter(
      (e) => !removeNodes.has(e.source!) && !removeNodes.has(e.target!),
    ),
  };
}
export function projectionRules(source: Source) {
  return (source.workspace.visual?.properties || []).map((p) => ({
    label: p.label,
    name: p.name,
    expression: p.expression,
  }));
}

/** Approximate the renderer's quadratic/cubic curve with bounded clipping segments. */
export function curveInRect(
  a: { x: number; y: number },
  b: { x: number; y: number },
  controls: number[] | null | undefined,
  r: Rect,
) {
  if (!controls?.length) return segmentInRect(a, b, r);
  let prior = a;
  for (let i = 1; i <= 20; i++) {
    const t = i / 20,
      u = 1 - t;
    const next =
      controls.length === 4
        ? {
            x:
              u * u * u * a.x +
              3 * u * u * t * controls[0] +
              3 * u * t * t * controls[2] +
              t * t * t * b.x,
            y:
              u * u * u * a.y +
              3 * u * u * t * controls[1] +
              3 * u * t * t * controls[3] +
              t * t * t * b.y,
          }
        : {
            x: u * u * a.x + 2 * u * t * controls[0] + t * t * b.x,
            y: u * u * a.y + 2 * u * t * controls[1] + t * t * b.y,
          };
    if (segmentInRect(prior, next, r)) return true;
    prior = next;
  }
  return false;
}

/** Validate local view metadata before an optimistic update can hide physical fields. */
export function checkVisual(source: Source, value: VisualSettings) {
  if (
    value.version !== 1 ||
    value.groups.length > 10 ||
    value.properties.length > 10
  )
    throw new Error("At most ten groups and ten virtual properties");
  const names = new Set<string>();
  for (const p of value.properties) {
    const node = source.mapping?.nodes.find((n) => n.label === p.label),
      table = source.tables.find((t) => t.name === node?.table);
    if (
      !node ||
      !/^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(p.name) ||
      p.name.startsWith("__hdc_") ||
      names.has(p.label + ":" + p.name) ||
      table?.fields.some((f) => f.name === p.name)
    )
      throw new Error(
        "Choose a unique virtual property name that does not replace a physical field",
      );
    if (
      !p.expression.trim() ||
      new TextEncoder().encode(p.expression).length > 2000
    )
      throw new Error("Use an expression of 1–2000 bytes");
    names.add(p.label + ":" + p.name);
  }
  return value;
}

interface Pannable {
  centerAt(): { x: number; y: number } | undefined;
  centerAt(x: number, y: number): unknown;
  zoom(): number;
}
/** Pans a force-graph canvas while the right button is held, as the 3D view's orbit controls do.
 * force-graph's own pan listens to the left button only. A right-click without moving still opens menus. */
export function panOnRightDrag(
  event: { button: number; clientX: number; clientY: number; target: unknown },
  graph: Pannable | null | undefined,
) {
  // Only the canvas pans; buttons and menus drawn over it keep their own right-click.
  const onCanvas = event.target instanceof HTMLCanvasElement;
  const start = event.button === 2 && onCanvas ? graph?.centerAt() : undefined;
  if (!graph || !start) return;
  const k = graph.zoom();
  const move = (e: PointerEvent) =>
    graph.centerAt(
      start.x - (e.clientX - event.clientX) / k,
      start.y - (e.clientY - event.clientY) / k,
    );
  const end = () => {
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", end, true);
    window.removeEventListener("pointercancel", end, true);
  };
  // Capture runs before force-graph's own move listener. Each centerAt ends a zoom gesture, which clears
  // force-graph's drag flag; its listener then sets the flag again, so releasing doesn't count as a click.
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", end, true);
  window.addEventListener("pointercancel", end, true);
}
