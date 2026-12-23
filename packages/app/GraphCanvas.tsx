import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ForceGraph from "react-force-graph-2d";
import type { Map as MapLibreMap } from "maplibre-gl";
import type {
  ForceGraphMethods,
  NodeObject,
  LinkObject,
} from "react-force-graph-2d";
import type { Entity, Graph, MapFile, Source } from "./types";
import { displayLabel, entityName, iconFor, typeStyle } from "./appearance";
import { forceCollide, forceX, forceY } from "d3-force-3d";
import {
  graphData,
  linkMidpoint,
  countSide,
  linkArrow,
  linkCurvature,
  loopCurvature,
  graphBounds,
  nodeBadgeCenter,
} from "./graph-data";
import { layouts, schemaLayouts, layoutPositions, graphScope } from "./layouts";
import {
  entityCoordinate,
  fitZoom,
  mapCamera,
  MAX_MAP_ZOOM,
  WORLD_SIZE,
  type Coordinate,
  centroid,
} from "./map";
import type { Layout } from "./layouts";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { useHoverDial } from "./useHoverDial";
import { NodeActions, type CanvasAction } from "./NodeActions";
import {
  groupedGraph,
  groupRadius,
  positionGroupMembers,
  contextSelection,
  inRect,
  curveInRect,
  panOnRightDrag,
  type GroupRule,
  type ViewEntity,
} from "./graph-interactions";
import type { SavedQuery } from "./types";
import { escapeText } from "./local-work";
import {
  arrangeForce,
  holdForce,
  pushClear,
  release,
  settle,
  sizesChanged,
  type Point,
  type Positions,
} from "./stable-layout";
import {
  faArrowsRotate,
  faObjectGroup,
  faUnlock,
  faLayerGroup,
  faCircleQuestion,
  faExpand,
} from "@fortawesome/free-solid-svg-icons";

// MapLibre is large; only the Map layout loads it.
const MapBasemap = lazy(() =>
  import("./MapBasemap").then((m) => ({ default: m.MapBasemap })),
);

/** Screen-pixel cells shared by markers, names and relationship labels. */
function coveredCells(
  left: number,
  top: number,
  right: number,
  bottom: number,
  cell = 12,
) {
  const cells: string[] = [];
  for (let x = Math.floor(left / cell); x <= Math.floor(right / cell); x++)
    for (let y = Math.floor(top / cell); y <= Math.floor(bottom / cell); y++)
      cells.push(`${x}:${y}`);
  return cells;
}

const GESTURES_SEEN = "probe:gestures-seen";
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

function GestureList() {
  return (
    <ul className="gesture-list">
      <li>
        Hover or <kbd>Right-click</kbd> a node for actions: expand, pin, hide,
        saved queries
      </li>
      <li>
        Drag or <kbd>Right-drag</kbd> empty canvas to pan
      </li>
      <li>
        <kbd>Double-click</kbd> a node to expand or collapse its neighbours
      </li>
      <li>
        <kbd>Right-click</kbd> empty canvas to box select; <kbd>Shift</kbd> adds
        to the selection, <kbd>Esc</kbd> cancels
      </li>
      <li>
        <kbd>Ctrl</kbd> + drag to select a rectangle of records
      </li>
      <li>
        <kbd>{isMac ? "⌘" : "Ctrl"}</kbd> or <kbd>Shift</kbd> + click to add to
        the selection
      </li>
      <li>Drag a node to pin it; the unlock button releases all pins</li>
      <li>
        In the action ring, <kbd>Arrow keys</kbd> move, <kbd>Enter</kbd> runs,{" "}
        <kbd>Esc</kbd> closes
      </li>
    </ul>
  );
}

type Node = NodeObject & ViewEntity & { layoutAnchor?: Point };

function nodeLabelsOf(graph: Graph) {
  return [...new Set(graph.nodes.map((node) => node.label))].sort();
}
type Link = LinkObject<Node> & {
  entity: Entity;
  __controlPoints?: number[] | null;
};

/** Counts stay legible in screen pixels while anchored to graph coordinates.
 *
 * With `nodeRadius`, (x, y) is the node centre and the badge sits outside that node; otherwise it is centred on (x, y).
 */
let measureContext: CanvasRenderingContext2D | null | undefined;
/** A stable small number per id, so a relayout puts each edge on the same ring. */
function hash(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return Math.abs(h);
}
const textWidthCache = new Map<string, number>();
/** Width of label text in pixels; estimated where no canvas is available, as in tests. */
function textWidth(text: string, size: number) {
  if (!text) return 0;
  const key = `${size}:${text}`;
  const cached = textWidthCache.get(key);
  if (cached !== undefined) return cached;
  if (measureContext === undefined) {
    try {
      measureContext = document.createElement("canvas").getContext("2d");
    } catch {
      measureContext = null;
    }
  }
  const width = !measureContext
    ? text.length * size * 0.55
    : (() => {
        measureContext.font = `${size}px "Source Sans 3 Variable", system-ui`;
        return measureContext.measureText(text).width;
      })();
  if (textWidthCache.size > 2000) textWidthCache.clear();
  textWidthCache.set(key, width);
  return width;
}

function badgeRadius(
  ctx: CanvasRenderingContext2D,
  text: string,
  scale: number,
) {
  ctx.font = `600 ${12 / scale}px "Source Sans 3 Variable", system-ui`;
  return Math.max(10 / scale, ctx.measureText(text).width / 2 + 5 / scale);
}

function countBadge(
  ctx: CanvasRenderingContext2D,
  count: number | undefined,
  x: number,
  y: number,
  scale: number,
  nodeRadius?: number,
) {
  if (count === undefined) return;
  const text = count.toLocaleString();
  ctx.save();
  const radius = badgeRadius(ctx, text, scale);
  if (nodeRadius !== undefined)
    ({ x, y } = nodeBadgeCenter({ x, y }, nodeRadius, radius));
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#0A0A0D";
  ctx.fill();
  ctx.fillStyle = "#F1F0EC";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y);
  ctx.restore();
}
/** Graph canvas with direction arrows, fit and persistent drag positions. */
const TRAY_PAGE = 200;

export function GraphCanvas({
  graph,
  source,
  selected,
  onSelect,
  schema = false,
  theme,
  nodeDistance = 30,
  savedLayout,
  onLayoutChange,
  selectedIds = [],
  onMultiSelect,
  restoredPositions,
  onPositionsChange,
  onClear,
  onContextSelect,
  onExpand,
  onHide,
  onNeighbourhood,
  onShowInEmbeddings,
  embeddingTables,
  onKeepOnly,
  onExpandAll,
  onGroup,
  notice,
  onUndo,
  canUndo = false,
  expandedNodes = [],
  groups = [],
  expandedGroups = [],
  onToggleGroup,
  onSavedQuery,
  savedQueries = [],
  mapFile = null,
  readMapRange,
  onFindPath,
  route,
}: {
  graph: Graph;
  source: Source;
  selected: string | null;
  onSelect: (entity: Entity) => void;
  schema?: boolean;
  theme: "light" | "dark";
  nodeDistance?: number;
  savedLayout?: Layout;
  onLayoutChange?: (layout: Layout) => void;
  selectedIds?: string[];
  onMultiSelect?: (ids: string[]) => void;
  restoredPositions?: Record<string, { x: number; y: number }>;
  onClear?: () => void;
  onContextSelect?: (entity: Entity | null) => void;
  onExpand?: (entity: Entity, reveal?: boolean) => void;
  onHide?: (ids: string[]) => void;
  onNeighbourhood?: (entity: Entity) => void;
  /** Shows a mapped node's point in the Embeddings view when its table has an embedding column. */
  onShowInEmbeddings?: (entity: Entity) => void;
  /** Table names that contain at least one embedding column. */
  embeddingTables?: Set<string>;
  onKeepOnly?: (ids: string[]) => void;
  onExpandAll?: (entities: Entity[]) => void;
  onGroup?: (ids: string[]) => void;
  notice?: ReactNode;
  onUndo?: () => void;
  canUndo?: boolean;
  expandedNodes?: string[];
  groups?: GroupRule[];
  expandedGroups?: string[];
  onToggleGroup?: (id: string) => void;
  onSavedQuery?: (query: SavedQuery, entity?: Entity) => void;
  savedQueries?: SavedQuery[];
  mapFile?: MapFile | null;
  readMapRange?: (
    offset: number,
    length: number,
    revision: string,
  ) => Promise<ArrayBuffer>;
  /** Ring node first, then the other selected node. */
  onFindPath?: (ids: [string, string]) => void;
  /** Node and relationship IDs on a found route; everything else is dimmed. */
  route?: string[];
  onPositionsChange?: (
    positions: Record<string, { x: number; y: number }>,
  ) => void;
}) {
  // The armed one-shot drawing tool; Ctrl + drag draws a box without arming one.
  const [selectionMode, setSelectionMode] = useState<"box" | null>(null);
  const [gesturesSeen, setGesturesSeen] = useState(() => {
    try {
      return localStorage.getItem(GESTURES_SEEN) === "1";
    } catch {
      return true; // without storage, skip the hint rather than show it every time
    }
  });
  const [menu, setMenu] = useState<{
      node?: Node;
      fromHover?: boolean;
      x: number;
      y: number;
    } | null>(null),
    [rectangle, setRectangle] = useState<{
      start: { x: number; y: number };
      end: { x: number; y: number };
      add: boolean;
      cancelled?: boolean;
    } | null>(null);
  const boxDrag = useRef<typeof rectangle>(null),
    suppressClick = useRef(false),
    lastClick = useRef({ id: "", time: 0 });
  const projected = useMemo(
    () => (schema ? graph : groupedGraph(graph, groups, expandedGroups)),
    [graph, groups, expandedGroups, schema],
  );
  const container = useRef<HTMLDivElement>(null);
  const api = useRef<ForceGraphMethods<Node, Link> | undefined>(undefined);
  const dragged = useRef(false);
  const initiallyFitted = useRef(false);
  const lastFit = useRef(0);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const positions = useRef<
    Record<string, Record<string, { x: number; y: number }>>
  >({});
  // Where the settled Force layout fixed each node, kept apart from user pins.
  const settled = useRef<Record<string, Positions>>({});
  const fullLayout = useRef(true);
  const [relayouts, setRelayouts] = useState(0);
  const appliedRelayouts = useRef(0);
  const holding = useRef(false);
  const emittedPins = useRef<{ scope: string; pins: Positions } | null>(null);
  const scope = graphScope(source, schema);
  const [localLayout, setLayout] = useState<Layout>(() => {
    try {
      const saved = localStorage.getItem(
        `graph-layout-mode:${scope}`,
      ) as Layout;
      return layouts.includes(saved) ? saved : "force";
    } catch {
      return "force";
    }
  });
  const chosenLayout = savedLayout ?? localLayout;
  // Schema types have no coordinates, so a Map choice there falls back to Force.
  const layout = schema && chosenLayout === "map" ? "force" : chosenLayout;
  const onMap = layout === "map";
  // The tray lists records in pages so a long list stays quick to open.
  const [trayShown, setTrayShown] = useState(TRAY_PAGE);
  const coordinateSignature = nodeLabelsOf(graph)
    .map((label) => {
      const style = typeStyle(source, label);
      return `${label}:${style.latitude ?? ""}:${style.longitude ?? ""}`;
    })
    .join("|");
  /** On the Map layout, records without a valid coordinate wait in the tray instead of the canvas. */
  const mapView = useMemo(() => {
    if (!onMap) return { graph: projected, positions: {}, tray: [] };
    const records = new Map(graph.nodes.map((n) => [n.id, n]));
    const place = (node: Entity): Coordinate | null =>
      entityCoordinate(node.properties, typeStyle(source, node.label));
    const coordinate = (node: ViewEntity): Coordinate | null => {
      if (!node.group) return place(node);
      const points = node.group.members
        .map((id) => records.get(id))
        .map((member) => (member ? place(member) : null))
        .filter((p): p is Coordinate => !!p);
      return centroid(points);
    };
    // An expanded group's members sit at their own coordinates, so its ring is not drawn.
    const nodes = (projected.nodes as ViewEntity[]).filter(
      (n) => !n.group?.expanded,
    );
    const positions = layoutPositions(
      { ...projected, nodes },
      "map",
      coordinate,
    );
    const placed = nodes.filter((n) => positions[n.id]);
    const ids = new Set(placed.map((n) => n.id));
    return {
      graph: {
        ...projected,
        nodes: placed,
        edges: projected.edges.filter(
          (e) => ids.has(e.source!) && ids.has(e.target!),
        ),
      },
      positions,
      tray: nodes.filter((n) => !positions[n.id]),
    };
  }, [onMap, projected, graph, coordinateSignature]);
  const positionScope = `${scope}:${layout}`;
  useEffect(() => {
    // Map ignores pins from other layouts.
    if (!restoredPositions || onMap) return;
    // Pins this canvas just reported come back as props; they are already applied.
    if (
      emittedPins.current?.pins === restoredPositions &&
      emittedPins.current.scope === positionScope
    )
      return;
    const current = positions.current[positionScope];
    if (current) {
      const nextKeys = Object.keys(restoredPositions);
      const currKeys = Object.keys(current);
      if (
        nextKeys.length === currKeys.length &&
        nextKeys.every(
          (k) =>
            current[k] &&
            current[k].x === restoredPositions[k].x &&
            current[k].y === restoredPositions[k].y,
        )
      )
        return;
    }
    localStorage.setItem(
      `graph-layout:${positionScope}`,
      JSON.stringify(restoredPositions),
    );
    positions.current[positionScope] = restoredPositions;
    // Nodes without a restored pin go back to where the settled layout fixed them.
    const kept =
      layout === "force" ? (settled.current[positionScope] ?? {}) : {};
    for (const node of data.nodes) {
      const p = restoredPositions[node.id] ?? kept[node.id];
      if (!p) {
        node.fx = undefined;
        node.fy = undefined;
      }
      if (p) {
        node.x = p.x;
        node.y = p.y;
        node.fx = p.x;
        node.fy = p.y;
      }
    }
    positionGroupMembers(data.nodes);
    api.current?.d3ReheatSimulation();
  }, [restoredPositions, positionScope]);

  if (!positions.current[positionScope]) {
    try {
      positions.current[positionScope] = JSON.parse(
        localStorage.getItem(`graph-layout:${positionScope}`) ?? "{}",
      );
    } catch {
      positions.current[positionScope] = {};
    }
  }
  const priorData = useRef<{
    scope: string;
    nodes: Array<NodeObject & Entity>;
  } | null>(null);
  const data = useMemo(() => {
    const previous: Record<string, { x: number; y: number }> = {};
    if (priorData.current?.scope === positionScope) {
      for (const node of priorData.current.nodes) {
        if (node.x !== undefined && node.y !== undefined)
          previous[node.id] = { x: node.x, y: node.y };
      }
    }
    const next = graphData(
      mapView.graph,
      layout === "force"
        ? (positions.current[positionScope] ?? {})
        : onMap
          ? mapView.positions
          : layoutPositions(projected, layout),
      previous,
    );
    if (layout === "force") {
      // Settled nodes stay fixed and added nodes start beside their origin.
      // Only a new graph or Re-layout runs the full layout.
      const relayout = appliedRelayouts.current !== relayouts;
      appliedRelayouts.current = relayouts;
      const kept =
        !relayout &&
        arrangeForce(next.nodes, next.links, {
          previous,
          settled: settled.current[positionScope] ?? {},
          pins: positions.current[positionScope] ?? {},
        });
      if (!kept) settled.current[positionScope] = {};
      fullLayout.current = !kept;
    }
    for (const group of next.nodes as Node[]) {
      // On Map a collapsed group already sits at its members' average coordinate.
      if (!group.group || onMap) continue;
      const members = group.group.members;
      const old = members.map((id) => previous[id]).filter(Boolean);
      // In the Force layout a pinned or settled group stays where it was fixed.
      const fixed =
        layout === "force" && group.fx !== undefined && group.fy !== undefined
          ? { x: group.fx, y: group.fy }
          : undefined;
      const center =
        fixed ||
        previous[group.id] ||
        (old.length
          ? {
              x: old.reduce((sum, p) => sum + p.x, 0) / old.length,
              y: old.reduce((sum, p) => sum + p.y, 0) / old.length,
            }
          : { x: 100 * next.nodes.findIndex((n) => n.id === group.id), y: 0 });
      Object.assign(group, center);
      if (group.group.expanded) {
        group.fx = center.x;
        group.fy = center.y;
        for (const other of next.nodes) {
          if (other.id === group.id || members.includes(other.id)) continue;
          const dx = (other.x || 0) - center.x,
            dy = (other.y || 0) - center.y,
            distance = Math.hypot(dx, dy),
            clearance = groupRadius(members.length) + 36;
          if (distance >= clearance) continue;
          const x = center.x + (distance ? dx / distance : 1) * clearance,
            y = center.y + (distance ? dy / distance : 0) * clearance;
          if (layout === "force")
            pushClear(
              other,
              { x, y },
              !!positions.current[positionScope]?.[other.id],
            );
          else {
            Object.assign(other, { x, y });
            if (other.fx !== undefined) Object.assign(other, { fx: x, fy: y });
          }
        }
      }
    }
    positionGroupMembers(next.nodes);
    priorData.current = { scope: positionScope, nodes: next.nodes };
    return next;
  }, [projected, mapView, positionScope, layout, relayouts]);
  // The same nodes in a new object restart ForceGraph's layout, warm-up included.
  const [reruns, setReruns] = useState(0);
  const shownData = useMemo(
    () => (reruns ? { nodes: data.nodes, links: data.links } : data),
    [data, reruns],
  );
  // The first relationship between two nodes is straight; later ones, in either direction, curve.
  const parallel = useMemo(() => {
    const index = new Map<string, number>(),
      seen = new Map<string, number>();
    // On Map, records at one coordinate share their lines, so places are counted, not records.
    const end = (id: string | null) => {
      const places: Positions = mapView.positions;
      const at = onMap ? places[id ?? ""] : undefined;
      return at ? `${at.x},${at.y}` : String(id);
    };
    for (const edge of projected.edges) {
      const pair = [end(edge.source), end(edge.target)].sort().join("\n"),
        n = seen.get(pair) ?? 0;
      index.set(edge.id, n);
      seen.set(pair, n + 1);
    }
    return index;
  }, [projected, schema, onMap, mapView]);
  const nodeLabels = useMemo(() => nodeLabelsOf(graph), [graph]);
  // Paint callbacks check selection per node and edge every frame.
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const sizeSignature = nodeLabels
    .map((label) => `${label}:${typeStyle(source, label).size}`)
    .join("|");
  const styleRef = useRef(source);
  styleRef.current = source;
  /** The name and subtitle drawn under a node, shared by drawing and layout spacing. */
  const labelLines = (n: Node) => {
    const style = typeStyle(styleRef.current, n.label);
    const title = schema
      ? n.label
      : n.group
        ? String(n.key)
        : entityName(n, styleRef.current);
    return {
      title: title.length > 28 ? title.slice(0, 27) + "…" : title,
      subtitle:
        !schema && style.subtitleTemplate && !n.group
          ? displayLabel(style.subtitleTemplate, n.properties).slice(0, 48)
          : "",
    };
  };
  const paths = useRef(new Map<string, Path2D>());
  const labelCells = useRef(new Set<string>());
  // Moving icons need a fresh index each frame. Keep bins at least 48 graph
  // units wide so zooming in never creates thousands of cells per node.
  const forceIcons = useRef(new Map<string, (Point & { r: number })[]>());
  const forceFrame = useRef<{ origin?: Point; indexed: boolean } | null>(null);
  function inView(x: number, y: number, dx: number, dy: number) {
    const origin = forceFrame.current?.origin;
    return (
      !origin ||
      (x + origin.x >= -dx &&
        x + origin.x <= size.width + dx &&
        y + origin.y >= -dy &&
        y + origin.y <= size.height + dy)
    );
  }
  // force-graph advances the simulation between frame start and drawing.
  // Index the new positions when we first need them, once per frame.
  function indexForceIcons(ctx: CanvasRenderingContext2D, scale: number) {
    const frame = forceFrame.current;
    if (!frame || frame.indexed) return;
    frame.indexed = true;
    const cell = 48 * Math.max(1, scale);
    const reserve = (x: number, y: number, r: number) => {
      if (!inView(x, y, r + 12, r + 12)) return;
      const icon = { x, y, r };
      for (const key of coveredCells(x - r, y - r, x + r, y + r, cell)) {
        const bucket = forceIcons.current.get(key);
        if (bucket) bucket.push(icon);
        else forceIcons.current.set(key, [icon]);
      }
    };
    for (const n of data.nodes as Node[]) {
      if (n.x === undefined || n.y === undefined) continue;
      const x = n.x * scale,
        y = n.y * scale,
        size = nodeSize(n);
      // An expanded group's ring can contain text, but its icon and count cannot.
      reserve(x, y, (n.group?.expanded ? 12 : size) * scale + 1);
      if (n.group && n.schemaCount !== undefined) {
        ctx.save();
        const r =
          badgeRadius(ctx, n.schemaCount.toLocaleString(), scale) * scale;
        ctx.restore();
        const badge = nodeBadgeCenter({ x, y }, size * scale, r);
        reserve(badge.x, badge.y, r + 1);
      }
    }
  }
  function coversIcon(
    left: number,
    top: number,
    right: number,
    bottom: number,
  ) {
    if (!forceIcons.current.size) return false;
    const cell = 48 * Math.max(1, zoomScale.current);
    return coveredCells(left, top, right, bottom, cell).some((key) =>
      forceIcons.current
        .get(key)
        ?.some(
          ({ x, y, r }) =>
            Math.hypot(
              Math.max(left - x, 0, x - right),
              Math.max(top - y, 0, y - bottom),
            ) < r,
        ),
    );
  }
  // Edge labels are drawn after nodes so node labels win the collision grid.
  const edgeLabels = useRef<
    {
      text: string;
      x: number;
      y: number;
      /** Schema only: the relationship count, set beside the label on `side`. */
      count?: number;
      side?: { x: number; y: number };
    }[]
  >([]);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const colors =
    theme === "light"
      ? {
          background: "#FAF9F6",
          text: "#15141A",
          selected: "#A45128",
          link: "#8D8B97",
          linkText: "#5A5864",
        }
      : {
          background: "#0A0A0D",
          text: "#F1F0EC",
          selected: "#F2B088",
          link: "#706F7C",
          linkText: "#9C9BA8",
        };
  /** The canvas zoom of the frame being drawn; Map draws nodes at a fixed screen size. */
  const zoomScale = useRef(1);
  const unit = () => (onMap ? 1 / zoomScale.current : 1);
  function nodeSize(node: Node) {
    return node.group?.expanded
      ? groupRadius(node.group.members.length)
      : typeStyle(styleRef.current, node.label).size;
  }
  const nodeRadius = (node: Node) => nodeSize(node) * unit();
  /** Small and schema graphs name every node; larger ones only once zoomed in. */
  const labelsAlwaysShown = schema || data.nodes.length < 60;
  // Leave projected positions and relationship paths intact. Both hit testing
  // and painting need the same offsets, even before the first frame after zoom.
  const mapMarkers = useMemo(() => {
    // A reopened sample can arrive in a different order.
    const ordered = onMap
      ? [...data.nodes].sort(
          (a, b) => (a.x ?? 0) - (b.x ?? 0) || a.id.localeCompare(b.id),
        )
      : [];
    const markers = new Map<string, Point>();
    const occupied = new Set<string>();
    let zoom = 0;
    return (scale: number) => {
      if (zoom !== scale) {
        zoom = scale;
        markers.clear();
        occupied.clear();
        for (const n of ordered) {
          const x = (n.x ?? 0) * scale,
            y = (n.y ?? 0) * scale;
          const r = nodeSize(n) + 3;
          // Prefer horizontal callouts with room for a name. Bound displacement
          // in dense areas, leaving the original position as the last resort.
          const w = Math.max(96, 2 * r + 12),
            h = 2 * r + 48;
          const home = coveredCells(x - r, y - r, x + r, y + r);
          let cells = home;
          if (home.some((key) => occupied.has(key))) {
            for (const [dx, dy] of [
              [w, 0],
              [-w, 0],
              [0, h],
              [0, -h],
              [w, h],
              [-w, h],
              [w, -h],
              [-w, -h],
            ]) {
              const candidate = coveredCells(
                x + dx - r,
                y + dy - r,
                x + dx + r,
                y + dy + r,
              );
              if (candidate.some((key) => occupied.has(key))) continue;
              cells = candidate;
              markers.set(n.id, { x: (x + dx) / scale, y: (y + dy) / scale });
              break;
            }
          }
          cells.forEach((key) => occupied.add(key));
        }
      }
      return { markers, occupied };
    };
  }, [onMap, data, sizeSignature]);
  function marker(n: Node) {
    return (
      (onMap && mapMarkers(zoomScale.current).markers.get(n.id)) || {
        x: n.x ?? 0,
        y: n.y ?? 0,
      }
    );
  }
  const basemap = useRef<MapLibreMap | null>(null);
  /** The last zoom and centre force-graph reported; the map follows it. */
  const view = useRef({ k: 1, x: 0, y: 0 });
  function syncMap() {
    basemap.current?.jumpTo(mapCamera(view.current));
  }
  function fitMap(duration: number) {
    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity;
    for (const n of data.nodes) {
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) continue;
      left = Math.min(left, n.x!);
      right = Math.max(right, n.x!);
      top = Math.min(top, n.y!);
      bottom = Math.max(bottom, n.y!);
    }
    const empty = left === Infinity;
    const bounds = empty
      ? { left: 0, right: WORLD_SIZE, top: 0, bottom: WORLD_SIZE }
      : { left, right, top, bottom };
    api.current?.centerAt(
      (bounds.left + bounds.right) / 2,
      (bounds.top + bounds.bottom) / 2,
      duration,
    );
    api.current?.zoom(
      empty
        ? Math.max(1, Math.min(size.width, size.height) / WORLD_SIZE)
        : fitZoom(bounds, size.width, size.height),
      duration,
    );
  }
  function fitGraph(duration = 0): boolean {
    if (onMap) {
      fitMap(duration);
      return true;
    }
    if (!api.current || size.width <= 0 || size.height <= 0) return false;
    const bounds = graphBounds(
      (data.nodes as Node[]).map((node) => ({
        x: node.x ?? NaN,
        y: node.y ?? NaN,
        radius: nodeRadius(node),
      })),
      (data.links as Link[]).map((link) => ({
        source: link.source as Node,
        target: link.target as Node,
        controls: link.__controlPoints,
      })),
    );
    if (!bounds) return false;
    // Short canvases wrap the controls. Leave room for their actual width
    // and for two lines of text, while keeping half the height for the graph.
    const controls =
      container.current?.querySelector<HTMLElement>(".canvas-controls");
    const side = Math.max(70, (controls?.offsetWidth ?? 0) + 18);
    const vertical = Math.min(
      140,
      Math.max(72, size.height / 4),
      size.height / 2,
    );
    api.current.centerAt(
      (bounds.left + bounds.right) / 2,
      (bounds.top + bounds.bottom) / 2,
      duration,
    );
    api.current.zoom(
      Math.min(
        Math.max(1, size.width - 2 * side) /
          Math.max(1, bounds.right - bounds.left),
        Math.max(1, size.height - vertical) /
          Math.max(1, bounds.bottom - bounds.top),
      ),
      duration,
    );
    return true;
  }
  useEffect(() => {
    dragged.current = false;
    let frame = 0;
    let initialized = false;
    let pending: { width: number; height: number } | null = null;
    const observer = new ResizeObserver(([entry]) => {
      const next = {
        width: entry.contentRect.width,
        height: entry.contentRect.height,
      };
      if (!initialized && next.width > 0 && next.height > 0) {
        initialized = true;
        setSize(next);
        return;
      }
      pending = next;
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (pending) {
            const latest = pending;
            pending = null;
            setSize((prev) =>
              prev.width === latest.width && prev.height === latest.height
                ? prev
                : latest,
            );
          }
        });
      }
    });
    if (container.current) observer.observe(container.current);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);
  useEffect(() => {
    basemap.current?.resize();
    syncMap();
  }, [size.width, size.height]);
  const lastFitScope = useRef(positionScope);
  const lastFitRelayouts = useRef(relayouts);
  const lastFitEmpty = useRef(data.nodes.length === 0);
  useEffect(() => {
    const scopeChanged = lastFitScope.current !== positionScope;
    const relayoutChanged = lastFitRelayouts.current !== relayouts;
    const becameNonEmpty = lastFitEmpty.current && data.nodes.length > 0;
    lastFitScope.current = positionScope;
    lastFitRelayouts.current = relayouts;
    lastFitEmpty.current = data.nodes.length === 0;
    if (scopeChanged || relayoutChanged || becameNonEmpty) {
      initiallyFitted.current = false;
    }
    if (
      dragged.current ||
      (initiallyFitted.current && !scopeChanged && !relayoutChanged)
    )
      return;
    const frame = requestAnimationFrame(() => fitGraph());
    return () => cancelAnimationFrame(frame);
  }, [data, size.width, size.height, positionScope, relayouts, reduced]);
  // ForceGraph mounts only once the container has a size, so the forces wait for it.
  const mounted = size.width > 0 && size.height > 0;
  useEffect(() => {
    if (layout !== "force" || !mounted) return;
    api.current?.d3Force(
      "collide",
      forceCollide<Node>((node) => {
        if (node.group?.expanded)
          return groupRadius(node.group.members.length) + 12;
        const size = typeStyle(styleRef.current, node.label).size;
        // Large graphs show names only once zoomed in, where the label grid culls
        // overlaps, so only always-labelled small graphs reserve room for them.
        if (!labelsAlwaysShown) return size + 6;
        const { title, subtitle } = labelLines(node);
        // Labels are measured at 100% zoom. Two lines hang about 30 units below a node,
        // so r + 16 on each of two stacked nodes keeps the upper label off the lower node.
        const halfWidth =
          Math.max(textWidth(title, 12), textWidth(subtitle, 10)) / 2;
        return Math.max(size + 16, halfWidth + 4);
      }),
    );
    const degree = new Map<string, number>();
    for (const l of data.links) {
      const [s, t] = [l.source, l.target].map((end) =>
        typeof end === "object" ? (end as Node).id : String(end),
      );
      degree.set(s, (degree.get(s) ?? 0) + 1);
      degree.set(t, (degree.get(t) ?? 0) + 1);
    }
    const link = api.current?.d3Force("link");
    if (link && "distance" in link)
      (
        link as typeof link & { distance: (value: (l: Link) => number) => void }
      ).distance((l) => {
        const a = l.source as Node,
          b = l.target as Node;
        // Measured between node borders, so big nodes don't swallow their edges.
        const base = nodeDistance + nodeRadius(a) + nodeRadius(b);
        // A hub's neighbours sit on a few staggered rings, as in Ladybug Explorer,
        // so dozens of leaves fan out instead of crowding one circle.
        const hub = Math.max(degree.get(a.id) ?? 0, degree.get(b.id) ?? 0);
        return hub > 5 ? base * (1 + (hash(l.entity.id) % 3) * 0.5) : base;
      });
    // Repulsion keeps neighbours apart. Capping its reach keeps it local, so
    // hubs and their leaves form clusters instead of an even, structureless disc.
    const charge = api.current?.d3Force("charge");
    if (charge && "strength" in charge)
      (
        charge as typeof charge & {
          strength: (value: number) => typeof charge & {
            distanceMax: (value: number) => void;
          };
        }
      )
        .strength(-4 * nodeDistance)
        .distanceMax(13 * nodeDistance);
    // ForceGraph's own centring force shifts free nodes every tick when fixed
    // nodes hold the centre of mass away from zero, so the anchor pull replaces it.
    api.current?.d3Force("center", null);
    anchorForces();
    // Registered last, so it clears the velocity the other forces add while a node is dragged.
    api.current?.d3Force(
      "hold",
      holdForce<Node>(() => holding.current) as unknown as Parameters<
        ForceGraphMethods<Node, Link>["d3Force"]
      >[1],
    );
    // Only a new graph or Re-layout reheats everything. For added nodes
    // ForceGraph already starts a short run, and only they are free to move.
    if (fullLayout.current) {
      fullLayout.current = false;
      initiallyFitted.current = false;
      api.current?.d3ReheatSimulation();
    }
  }, [data, layout, nodeDistance, sizeSignature, mounted]);
  // A new node distance or node size spreads the whole graph again.
  const lastDistance = useRef(nodeDistance);
  useEffect(() => {
    if (lastDistance.current === nodeDistance) return;
    lastDistance.current = nodeDistance;
    setRelayouts((n) => n + 1);
  }, [nodeDistance]);
  const lastSizes = useRef<Record<string, number>>({});
  useEffect(() => {
    const sizes = Object.fromEntries(
      nodeLabels.map((label) => [label, typeStyle(source, label).size]),
    );
    if (sizesChanged(lastSizes.current, sizes)) setRelayouts((n) => n + 1);
    lastSizes.current = { ...lastSizes.current, ...sizes };
  }, [sizeSignature]);
  /** A weak pull to the centre stops disconnected pieces drifting apart; nodes laid out on their own are pulled to their anchor instead. */
  function anchorForces() {
    // A strong centre pull squeezes a large graph into an evenly filled disc.
    const pull = (n: Node) => (n.layoutAnchor ? 0.1 : 0.02);
    api.current?.d3Force(
      "x",
      forceX<Node>((n) => n.layoutAnchor?.x ?? 0).strength(pull),
    );
    api.current?.d3Force(
      "y",
      forceY<Node>((n) => n.layoutAnchor?.y ?? 0).strength(pull),
    );
  }
  /** Released pins drift back among their neighbours; in the Force layout every other node stays fixed. */
  function releaseLocally(ids: string[]) {
    if (!ids.length) return;
    const stored = settled.current[positionScope];
    for (const id of ids) delete stored?.[id];
    release(data.nodes as Node[], ids, data.links);
    anchorForces();
    positionGroupMembers(data.nodes);
    // With reduced motion the cooldown is zero ticks, so a reheat would settle
    // the released nodes before they move. A fresh graph object makes
    // ForceGraph run its warm-up ticks first, without animation.
    if (reduced) setReruns((n) => n + 1);
    else api.current?.d3ReheatSimulation();
  }
  useEffect(() => {
    let first = 0,
      second = 0;
    if (menu && !menu.fromHover) {
      api.current?.resumeAnimation();
      first = requestAnimationFrame(() => {
        const node =
          menu.node && data.nodes.find((n) => n.id === menu.node!.id);
        if (node) centerMenu(node);
        second = requestAnimationFrame(() => api.current?.pauseAnimation());
      });
    } else api.current?.resumeAnimation();
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
      api.current?.resumeAnimation();
    };
  }, [menu, data, size.width, size.height]);
  const dial = useHoverDial<Node>(!schema && !menu && !selectionMode, (hit) => {
    const node = data.nodes.find((n) => n.id === hit.id);
    if (!node || boxDrag.current || holding.current) return;
    const { x, y } = marker(node);
    const { k, x: cx, y: cy } = view.current;
    // onZoom reports the graph coordinates at the canvas centre.
    const point = {
      x: (x - cx) * k + size.width / 2,
      y: (y - cy) * k + size.height / 2,
    };
    // Hover must not move the camera or replace a selection.
    const clamp = (v: number, span: number) =>
      Math.max(Math.min(112, span / 2), Math.min(v, span - 112));
    setMenu({
      node,
      fromHover: true,
      x: clamp(point.x, size.width),
      y: clamp(point.y, size.height),
    });
  });
  // Always attached and reading the drag ref, so Escape works before a re-render.
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      dial.stop();
      // The ring consumes the first Escape. Keep drawing cancellation separate.
      if (menu) return;
      if (
        !boxDrag.current &&
        !selectionMode &&
        !schema &&
        (selected || selectedIds.length)
      ) {
        if (
          event.target instanceof Element &&
          event.target.closest(
            "input, textarea, select, [contenteditable], dialog, [role=dialog]",
          )
        )
          return;
        lastClick.current = { id: "", time: 0 };
        onMultiSelect?.([]);
        onContextSelect?.(null);
      }
      setSelectionMode(null);
      if (!boxDrag.current) return;
      // The release still arrives; it ends the cancelled drawing without selecting or clicking.
      boxDrag.current.cancelled = true;
      setRectangle(null);
      api.current?.resumeAnimation();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [
    menu,
    schema,
    selected,
    selectedIds,
    selectionMode,
    onMultiSelect,
    onContextSelect,
  ]);
  function persistPins() {
    const pins = { ...positions.current[positionScope] };
    emittedPins.current = { scope: positionScope, pins };
    onPositionsChange?.(pins);
    try {
      localStorage.setItem(
        `graph-layout:${positionScope}`,
        JSON.stringify(pins),
      );
    } catch {}
  }
  function pin(node: Node) {
    // Copy the pin map so Undo snapshots remain intact.
    const pins = (positions.current[positionScope] = {
      ...positions.current[positionScope],
    });
    const unpin = !!pins[node.id];
    if (unpin) delete pins[node.id];
    else {
      node.fx = node.x || 0;
      node.fy = node.y || 0;
      pins[node.id] = { x: node.fx, y: node.fy };
    }
    persistPins();
    setMenu(null);
    if (layout !== "force") {
      if (unpin) {
        node.fx = undefined;
        node.fy = undefined;
      }
      api.current?.d3ReheatSimulation();
    } else if (unpin) releaseLocally([node.id]);
  }
  function clearStage() {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    setMenu(null);
    onClear?.();
  }
  function centerMenu(node: Node) {
    const { x, y } = marker(node);
    api.current?.centerAt(x, y, reduced ? 0 : 180);
  }
  function openMenu(node: Node | undefined, event: MouseEvent) {
    event.preventDefault();
    if (schema) return;
    if (node) {
      dragged.current = true;
      onMultiSelect?.(
        contextSelection(node.group?.members || [node.id], selectedIds),
      );
      onContextSelect?.(node.group ? null : node);
      centerMenu(node);
      setMenu({ node, x: size.width / 2, y: size.height / 2 });
    } else {
      const r = container.current!.getBoundingClientRect();
      setMenu({
        x: Math.min(size.width - 260, Math.max(8, event.clientX - r.left)),
        y: Math.min(size.height - 160, Math.max(8, event.clientY - r.top)),
      });
    }
  }
  const hideIds = menu?.node
    ? contextSelection(menu.node.group?.members || [menu.node.id], selectedIds)
    : [];
  const pathOther =
    menu?.node && !menu.node.group && hideIds.length === 2
      ? hideIds.find((id) => id !== menu.node!.id)
      : undefined;
  const pathPair: [string, string] | null =
    menu?.node &&
    pathOther &&
    hideIds.includes(menu.node.id) &&
    graph.nodes.some((n) => n.id === pathOther)
      ? [menu.node.id, pathOther]
      : null;
  const pathActions: CanvasAction[] = onFindPath
    ? [
        {
          id: "path",
          label: "Find path",
          symbol: "⇝",
          disabled: !pathPair,
          hint: pathPair
            ? undefined
            : "Select exactly two nodes to find a path between them",
          run: () => {
            onFindPath(pathPair!);
            setMenu(null);
          },
        },
      ]
    : [];
  const nodeIds = new Set(graph.nodes.map((n) => n.id)),
    selectedNodes = hideIds.filter((id) => nodeIds.has(id)),
    // A selected node's ring acts on the whole selection; a group keeps its own ring.
    selectionRing =
      !!menu?.node && !menu.node.group && selectedNodes.length > 1,
    // Pins apply to drawn nodes: a collapsed group counts once when all its members are selected.
    chosen = new Set(selectedNodes),
    pinTargets = (data.nodes as Node[]).filter((n) =>
      n.group
        ? !n.group.expanded && n.group.members.every((id) => chosen.has(id))
        : chosen.has(n.id),
    ),
    allPinned = pinTargets.every(
      (n) => positions.current[positionScope]?.[n.id],
    );
  function pinAll(nodes: Node[], on: boolean) {
    const pins = (positions.current[positionScope] = {
      ...positions.current[positionScope],
    });
    for (const node of nodes) {
      if (on) {
        node.fx = node.x || 0;
        node.fy = node.y || 0;
        pins[node.id] = { x: node.fx, y: node.fy };
      } else {
        delete pins[node.id];
        node.fx = undefined;
        node.fy = undefined;
      }
    }
    positionGroupMembers(data.nodes);
    persistPins();
    setMenu(null);
    if (!on && layout === "force") releaseLocally(nodes.map((node) => node.id));
    else api.current?.d3ReheatSimulation();
  }
  function run(action: () => void) {
    return () => {
      action();
      setMenu(null);
    };
  }
  // Empty canvas offers the drawing tools; a selected node's ring offers whole-selection actions.
  const extraActions: CanvasAction[] = !menu?.node
    ? [
        {
          id: "box",
          label: "Box select",
          symbol: "▭",
          run: run(() => setSelectionMode("box")),
        },
      ]
    : [
        ...pathActions,
        {
          id: "expand-all",
          label: `Expand all · ${selectedNodes.length}`,
          symbol: "↔",
          disabled: !onExpandAll,
          run: run(() => {
            const ids = new Set(selectedNodes);
            onExpandAll?.(graph.nodes.filter((n) => ids.has(n.id)));
          }),
        },
        {
          id: "keep-only",
          label: `Keep only · ${selectedNodes.length}`,
          symbol: "◎",
          disabled: !onKeepOnly,
          run: run(() => onKeepOnly?.(hideIds)),
        },
        {
          id: "pin-all",
          disabled: onMap,
          hint: onMap
            ? "Map positions come from latitude and longitude"
            : undefined,
          label: `${allPinned ? "Unpin" : "Pin"} all · ${pinTargets.length}`,
          symbol: "⌖",
          run: () => pinAll(pinTargets, !allPinned),
        },
        {
          id: "group",
          label: `Group · ${selectedNodes.length}`,
          symbol: "⊕",
          disabled: !onGroup,
          run: run(() => onGroup?.(selectedNodes)),
        },
        {
          id: "hide",
          label: `Hide · ${hideIds.length}`,
          symbol: "−",
          run: run(() => onHide?.(hideIds)),
        },
        {
          id: "undo",
          label: "Undo",
          symbol: "↶",
          disabled: !canUndo,
          run: run(() => onUndo?.()),
        },
      ];
  const routeSet = useMemo(
    () => (route?.length ? new Set(route) : null),
    [route],
  );
  /** Off the highlighted route, counting a group or bundled edge by its members. */
  function offRoute(id: string, members?: string[]) {
    return (
      !!routeSet && !routeSet.has(id) && !members?.some((m) => routeSet.has(m))
    );
  }
  function startBox(event: React.PointerEvent<HTMLDivElement>) {
    if (
      schema ||
      !(event.ctrlKey || selectionMode) ||
      event.button !== 0 ||
      (event.target instanceof Element &&
        event.target.closest('button,[role="menu"]'))
    )
      return;
    const r = event.currentTarget.getBoundingClientRect(),
      p = { x: event.clientX - r.left, y: event.clientY - r.top };
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    api.current?.pauseAnimation();
    boxDrag.current = {
      start: p,
      end: p,
      add: event.shiftKey,
    };
    setRectangle(boxDrag.current);
  }
  function moveBox(event: React.PointerEvent<HTMLDivElement>) {
    if (!boxDrag.current) return;
    event.preventDefault();
    event.stopPropagation();
    if (boxDrag.current.cancelled) return;
    const r = event.currentTarget.getBoundingClientRect(),
      end = { x: event.clientX - r.left, y: event.clientY - r.top };
    boxDrag.current = { ...boxDrag.current, end };
    setRectangle(boxDrag.current);
  }
  function endBox(event: React.PointerEvent<HTMLDivElement>) {
    const box = boxDrag.current;
    if (!box) return;
    event.preventDefault();
    event.stopPropagation();
    boxDrag.current = null;
    setRectangle(null);
    api.current?.resumeAnimation();
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    suppressClick.current = true;
    setSelectionMode(null);
    if (box.cancelled) return;
    const base = box.add ? selectedIds : [];
    if (Math.hypot(box.start.x - box.end.x, box.start.y - box.end.y) < 3) {
      if (!box.add) onClear?.();
      return;
    }
    const screen = (n: Node) =>
      api.current!.graph2ScreenCoords(n.x || 0, n.y || 0);
    const rect = {
        left: Math.min(box.start.x, box.end.x),
        right: Math.max(box.start.x, box.end.x),
        top: Math.min(box.start.y, box.end.y),
        bottom: Math.max(box.start.y, box.end.y),
      },
      ids = new Set(base);
    for (const n of data.nodes as Node[]) {
      const { x, y } = marker(n);
      if (inRect(api.current!.graph2ScreenCoords(x, y), rect))
        (n.group?.members || [n.id]).forEach((id) => ids.add(id));
    }
    for (const l of data.links) {
      const a =
          typeof l.source === "object"
            ? (l.source as Node)
            : (data.nodes.find((n) => n.id === l.source) as Node),
        b =
          typeof l.target === "object"
            ? (l.target as Node)
            : (data.nodes.find((n) => n.id === l.target) as Node);
      if (
        a &&
        b &&
        curveInRect(
          screen(a),
          screen(b),
          (l as Link).__controlPoints?.map((v, i) =>
            i % 2 === 0
              ? api.current!.graph2ScreenCoords(v, 0).x
              : api.current!.graph2ScreenCoords(0, v).y,
          ),
          rect,
        )
      )
        ((l.entity as ViewEntity).memberEdges || [l.entity.id]).forEach((id) =>
          ids.add(id),
        );
    }
    onMultiSelect?.([...ids]);
  }
  function relationshipColor(l: Link) {
    if (routeSet)
      return offRoute(l.entity.id, (l.entity as ViewEntity).memberEdges)
        ? colors.link + "33"
        : colors.selected;
    return selected === l.entity.id ||
      selectedSet.has(l.entity.id) ||
      (l.entity as ViewEntity).memberEdges?.some((id) => selectedSet.has(id))
      ? colors.selected
      : colors.link;
  }
  return (
    <div
      className="graph-canvas"
      ref={container}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={(e) => panOnRightDrag(e, api.current)}
      {...dial.events}
      onPointerDownCapture={(e) => {
        // A box gesture may never emit a canvas click. Its suppression
        // must not swallow the first click of the next gesture.
        suppressClick.current = false;
        dial.stop();
        startBox(e);
      }}
      onPointerMoveCapture={(e) => {
        dial.events.onPointerMoveCapture(e);
        moveBox(e);
      }}
      onPointerUpCapture={endBox}
      data-drawing={selectionMode || undefined}
      onPointerCancel={() => {
        boxDrag.current = null;
        setRectangle(null);
        api.current?.resumeAnimation();
      }}
    >
      {onMap && (
        <Suspense fallback={null}>
          <MapBasemap
            file={mapFile}
            theme={theme}
            readRange={readMapRange}
            onReady={(map) => {
              basemap.current = map;
              syncMap();
            }}
          />
        </Suspense>
      )}
      {size.width > 0 && size.height > 0 && (
        <ForceGraph<Node, Link>
          ref={api}
          width={size.width}
          height={size.height}
          graphData={shownData}
          backgroundColor={onMap ? "rgba(0,0,0,0)" : colors.background}
          minZoom={onMap ? 1 : 0.01}
          maxZoom={onMap ? 2 ** MAX_MAP_ZOOM : 1000}
          enableNodeDrag={!onMap}
          onZoom={(next) => {
            view.current = next;
            // force-graph paints hit areas before onRenderFramePre, so they need the new zoom now.
            zoomScale.current = next.k;
            syncMap();
          }}
          nodeId="id"
          nodeRelSize={1}
          // force-graph renders tooltip strings as HTML, so dataset text must be escaped.
          nodeLabel={(n) =>
            escapeText(
              schema
                ? n.schemaCount === undefined
                  ? n.label
                  : `${n.label}: ${n.schemaCount.toLocaleString()} nodes`
                : entityName(n, source),
            )
          }
          nodeVal={(n) => nodeRadius(n) ** 2}
          onNodeHover={dial.hover}
          onNodeRightClick={openMenu}
          onBackgroundRightClick={(event) => openMenu(undefined, event)}
          onBackgroundClick={clearStage}
          linkLabel={(l) =>
            escapeText(
              schema
                ? l.entity.schemaCount === undefined
                  ? l.entity.label
                  : `${l.entity.label}: ${l.entity.schemaCount.toLocaleString()} relationships`
                : l.entity.label,
            )
          }
          linkColor={relationshipColor}
          linkWidth={(l) =>
            // force-graph draws edges at a fixed screen width; thinning them below
            // 100% zoom keeps a zoomed-out graph from reading as a tangle of lines.
            Math.min(1, Math.max(0.4, zoomScale.current)) *
            ((routeSet &&
              !offRoute(l.entity.id, (l.entity as ViewEntity).memberEdges)) ||
            selected === l.entity.id ||
            selectedSet.has(l.entity.id) ||
            (l.entity as ViewEntity).memberEdges?.some((id) =>
              selectedSet.has(id),
            )
              ? 2.5
              : 1.2)
          }
          linkCurvature={(l) => {
            const a = l.source as Node,
              b = l.target as Node,
              parallelIndex = parallel.get(l.entity.id) ?? 0;
            // A relationship within one coordinate has no length, so it is a loop. Zooming the map
            // never enlarges it: the first stands 20 pixels clear of the largest node, later ones
            // further, so loops on nodes of different sizes never coincide.
            if (onMap && a.x === b.x && a.y === b.y) {
              const largest = Math.max(
                ...nodeLabels.map((label) => typeStyle(source, label).size),
              );
              return loopCurvature(
                (largest + 20 + 12 * parallelIndex) * unit(),
              );
            }
            return linkCurvature({
              selfLoop: l.entity.source === l.entity.target,
              schema,
              parallelIndex,
              sameRow:
                layout !== "force" &&
                !onMap &&
                a.y !== undefined &&
                b.y !== undefined &&
                Math.abs(a.y - b.y) < 1,
            });
          }}
          warmupTicks={layout !== "force" ? 0 : reduced ? 80 : 120}
          cooldownTicks={layout !== "force" ? 0 : reduced ? 0 : 30}
          onRenderFramePre={(_, scale) => {
            zoomScale.current = scale;
            labelCells.current.clear();
            forceIcons.current.clear();
            forceFrame.current =
              layout === "force" &&
              !schema &&
              (scale > 0.55 || data.nodes.length < 60)
                ? {
                    indexed: false,
                    origin: api.current?.graph2ScreenCoords(0, 0),
                  }
                : null;
            if (onMap)
              mapMarkers(scale).occupied.forEach((key) =>
                labelCells.current.add(key),
              );
            edgeLabels.current = [];
          }}
          onRenderFramePost={(ctx, scale) => {
            if (edgeLabels.current.length) indexForceIcons(ctx, scale);
            ctx.save();
            // Use screen pixels so WebKit never rounds tiny map fonts.
            ctx.scale(1 / scale, 1 / scale);
            const mono = '10px "JetBrains Mono Variable", monospace';
            ctx.font = mono;
            ctx.textAlign = "center";
            // Schema labels sit centred on their edge; graph labels sit just above it.
            ctx.textBaseline = schema ? "middle" : "alphabetic";
            ctx.lineWidth = 3;
            ctx.lineJoin = "round";
            ctx.strokeStyle = colors.background;
            ctx.fillStyle = colors.linkText;
            const [top, bottom] = schema ? [7, 7] : [12, 4];
            for (const label of edgeLabels.current) {
              const { text } = label,
                x = label.x * scale,
                y = label.y * scale;
              const half = ctx.measureText(text).width / 2;
              if (!inView(x, y, half + 12, 16)) continue;
              if (coversIcon(x - half - 2, y - top, x + half + 2, y + bottom))
                continue;
              const cells = coveredCells(
                x - half,
                y - top + 2,
                x + half,
                y + bottom - 2,
              );
              if (cells.some((key) => labelCells.current.has(key))) continue;
              if (schema) {
                // Mask the edge behind the label so it reads as the edge's name.
                ctx.fillStyle = colors.background;
                ctx.fillRect(x - half - 4, y - top, half * 2 + 8, top + bottom);
                ctx.fillStyle = colors.text;
              }
              ctx.strokeText(text, x, y);
              ctx.fillText(text, x, y);
              cells.forEach((key) => labelCells.current.add(key));
              if (label.count !== undefined && label.side) {
                // The count is secondary: smaller, muted, and set off to one side of the label.
                const count = label.count.toLocaleString();
                ctx.font = '10px "Source Sans 3 Variable", system-ui';
                const width = ctx.measureText(count).width,
                  { x: nx, y: ny } = label.side,
                  away =
                    Math.abs(nx) * (half + 6 + width / 2) +
                    Math.abs(ny) * (bottom + 8);
                ctx.fillStyle = colors.linkText;
                ctx.strokeText(count, x + nx * away, y + ny * away);
                ctx.fillText(count, x + nx * away, y + ny * away);
                ctx.font = mono;
              }
            }
            ctx.restore();
          }}
          onEngineTick={() => {
            positionGroupMembers(data.nodes);
            if (!dragged.current && !initiallyFitted.current) {
              if (fitGraph(0)) {
                lastFit.current = performance.now();
                initiallyFitted.current = true;
              }
            }
          }}
          onEngineStop={() => {
            // Warm-up ticks skip onEngineTick, so members catch up with their group first.
            positionGroupMembers(data.nodes);
            // A drag held past the cooldown stops the engine with the layout
            // unfinished; drag end restarts it, and the layout settles then.
            if (layout === "force" && !holding.current)
              settled.current[positionScope] = {
                ...settled.current[positionScope],
                ...settle(
                  data.nodes as Node[],
                  positions.current[positionScope] ?? {},
                ),
              };
            if (!dragged.current) {
              if (fitGraph(0)) {
                lastFit.current = performance.now();
                initiallyFitted.current = true;
              }
            }
          }}
          onNodeDrag={(node) => {
            dial.stop();
            dragged.current = true;
            holding.current = true;
            if (node.group?.expanded) positionGroupMembers(data.nodes);
          }}
          onNodeClick={(n, event) => {
            if (suppressClick.current) {
              suppressClick.current = false;
              return;
            }
            setMenu(null);
            const now = performance.now(),
              double =
                lastClick.current.id === n.id &&
                now - lastClick.current.time < 350;
            lastClick.current = { id: double ? "" : n.id, time: now };
            if (n.group) {
              if (double) onToggleGroup?.(n.group.id);
              else onMultiSelect?.(n.group.members);
              return;
            }
            if (double && !schema) {
              onExpand?.(n);
              return;
            }
            if (event.ctrlKey || event.metaKey || event.shiftKey)
              onMultiSelect?.(
                selectedSet.has(n.id)
                  ? selectedIds.filter((id) => id !== n.id)
                  : [...selectedIds, n.id],
              );
            else {
              onMultiSelect?.([n.id]);
              onSelect(n);
            }
          }}
          onLinkClick={(l, event) => {
            if (suppressClick.current) {
              suppressClick.current = false;
              return;
            }
            setMenu(null);
            if ((l.entity as ViewEntity).memberEdges) {
              onMultiSelect?.((l.entity as ViewEntity).memberEdges!);
              return;
            }
            if (event.ctrlKey || event.metaKey || event.shiftKey)
              onMultiSelect?.(
                selectedSet.has(l.entity.id)
                  ? selectedIds.filter((id) => id !== l.entity.id)
                  : [...selectedIds, l.entity.id],
              );
            else {
              onMultiSelect?.([l.entity.id]);
              onSelect(l.entity);
            }
          }}
          onNodeDragEnd={(n) => {
            holding.current = false;
            positionGroupMembers(data.nodes);
            if (n.x !== undefined && n.y !== undefined) {
              n.fx = n.x;
              n.fy = n.y;
              // A new map: the old one is the parent's restoredPositions, which Undo snapshots.
              const pins = (positions.current[positionScope] = {
                ...positions.current[positionScope],
                [n.id]: { x: n.x, y: n.y },
              });
              emittedPins.current = { scope: positionScope, pins };
              onPositionsChange?.(pins);
              try {
                localStorage.setItem(
                  `graph-layout:${positionScope}`,
                  JSON.stringify(positions.current[positionScope]),
                );
              } catch {
                /* Layout is optional when browser storage is unavailable. */
              }
            }
          }}
          nodeCanvasObject={(n, ctx, scale) => {
            const style = typeStyle(styleRef.current, n.label);
            const { x, y } = marker(n),
              r = nodeRadius(n),
              dim = offRoute(n.id, n.group?.members);
            ctx.save();
            if (dim) ctx.globalAlpha = 0.2;
            if (onMap && (x !== n.x || y !== n.y)) {
              ctx.beginPath();
              ctx.moveTo(n.x ?? 0, n.y ?? 0);
              ctx.lineTo(x, y);
              ctx.lineWidth = 1 / scale;
              ctx.strokeStyle = style.color;
              ctx.stroke();
              ctx.beginPath();
              ctx.arc(n.x ?? 0, n.y ?? 0, 2 / scale, 0, Math.PI * 2);
              ctx.fillStyle = style.color;
              ctx.fill();
            }
            ctx.beginPath();
            ctx.arc(x, y, r, 0, Math.PI * 2);
            ctx.fillStyle = n.group?.expanded
              ? style.color + "22"
              : style.color;
            ctx.fill();
            // Below a few screen pixels the outline and icon only muddy the dot.
            const tiny = r * scale < 5;
            if (!tiny) {
              ctx.strokeStyle = colors.link;
              ctx.lineWidth = 1 / scale;
              ctx.stroke();
            }
            if (n.group?.expanded) {
              ctx.strokeStyle = style.color;
              ctx.lineWidth = 2 / scale;
              ctx.stroke();
            }
            if (
              selected === n.id ||
              selectedSet.has(n.id) ||
              n.group?.members.every((id) => selectedSet.has(id))
            ) {
              ctx.strokeStyle = colors.selected;
              ctx.lineWidth = 2 / scale;
              ctx.stroke();
              ctx.beginPath();
              ctx.arc(x, y, r + 5 / scale, 0, Math.PI * 2);
              ctx.strokeStyle = style.color;
              ctx.stroke();
            }
            if (tiny && !n.group?.expanded) {
              ctx.restore();
            } else {
              const icon = iconFor(style.icon);
              const [w, h, , , path] = icon.icon;
              const key = icon.iconName;
              if (!paths.current.has(key))
                paths.current.set(
                  key,
                  new Path2D(Array.isArray(path) ? path.join(" ") : path),
                );
              const factor =
                ((n.group?.expanded ? 12 : r) * 1.13) / Math.max(w, h);
              ctx.translate(x - (w * factor) / 2, y - (h * factor) / 2);
              ctx.scale(factor, factor);
              ctx.fillStyle = "#0A0A0D";
              ctx.fill(paths.current.get(key)!);
              ctx.restore();
            }
            // Include nodes just offscreen. A side label can occupy the width
            // of 48 subtitle characters at 10px or 28 title characters at the zoomed font size.
            if (
              (scale > 0.55 ||
                selected === n.id ||
                (!schema && labelsAlwaysShown)) &&
              inView(
                x * scale,
                y * scale,
                r * scale +
                  Math.max(48 * 10, 28 * Math.max(12, 3 * scale)) +
                  16,
                r * scale + 48,
              )
            ) {
              indexForceIcons(ctx, scale);
              ctx.save();
              if (dim) ctx.globalAlpha = 0.2;
              ctx.scale(1 / scale, 1 / scale);
              const fontSize = onMap ? 12 : Math.max(3 * scale, 12);
              const font = `${fontSize}px "Source Sans 3 Variable", system-ui`;
              const small = '10px "Source Sans 3 Variable", system-ui';
              ctx.textAlign = "center";
              ctx.fillStyle = selected === n.id ? colors.selected : colors.text;
              const { title: visible, subtitle } = labelLines(n);
              const cx = x * scale;
              ctx.font = small;
              const subtitleWidth = ctx.measureText(subtitle).width;
              ctx.font = font;
              const halfWidth =
                Math.max(ctx.measureText(visible).width, subtitleWidth) / 2 + 3;
              // Leave a full cell between the map hit area and the text.
              // Try above when another marker blocks the space below.
              const bottom = subtitle ? 16 : 3;
              // Schema labels grow with zoom, so their gap below the node grows with them.
              const below = onMap ? 26 : schema ? fontSize + 7 : 13;
              const candidates = [[cx, (y + r) * scale + below]];
              if (onMap || forceIcons.current.size)
                candidates.push([
                  cx,
                  (y - r) * scale - (onMap ? 15 : 3) - bottom,
                ]);
              // Short Force views have more space beside the graph than above it.
              if (forceIcons.current.size && size.height <= 330) {
                const dx = r * scale + halfWidth + 3;
                const baseline = y * scale + (subtitle ? -2 : 4);
                candidates.push([cx - dx, baseline], [cx + dx, baseline]);
              }
              for (const [labelX, labelY] of candidates) {
                if (
                  coversIcon(
                    labelX - halfWidth,
                    labelY - 11,
                    labelX + halfWidth,
                    labelY + bottom,
                  )
                )
                  continue;
                const cells = coveredCells(
                  labelX - halfWidth,
                  labelY - 11,
                  labelX + halfWidth,
                  labelY + bottom,
                );
                if (
                  !schema &&
                  (onMap || selected !== n.id) &&
                  cells.some((key) => labelCells.current.has(key))
                )
                  continue;
                ctx.lineWidth = 3;
                ctx.lineJoin = "round";
                ctx.strokeStyle = colors.background;
                ctx.strokeText(visible, labelX, labelY);
                ctx.fillText(visible, labelX, labelY);
                if (subtitle) {
                  ctx.font = small;
                  ctx.fillText(subtitle, labelX, labelY + 13);
                }
                cells.forEach((key) => labelCells.current.add(key));
                break;
              }
              ctx.restore();
            }
            if (schema || n.group)
              countBadge(ctx, n.schemaCount, x, y, scale, r);
          }}
          nodePointerAreaPaint={(n, color, ctx) => {
            ctx.fillStyle = color;
            ctx.beginPath();
            const { x, y } = marker(n);
            ctx.arc(x, y, nodeRadius(n) + 3 * unit(), 0, 2 * Math.PI);
            ctx.fill();
          }}
          // force-graph pads link hit strokes by 2 graph units, thousands of pixels at map zoom.
          // On Map, the hit stroke follows the drawn line at a fixed screen width.
          linkPointerAreaPaint={
            onMap
              ? (l, color, ctx, scale) => {
                  const source = l.source as Node,
                    target = l.target as Node;
                  const x = target.x ?? 0,
                    y = target.y ?? 0,
                    bend = l.__controlPoints;
                  ctx.strokeStyle = color;
                  ctx.lineWidth = 8 / scale;
                  ctx.beginPath();
                  ctx.moveTo(source.x ?? 0, source.y ?? 0);
                  if (bend?.length === 4)
                    ctx.bezierCurveTo(bend[0], bend[1], bend[2], bend[3], x, y);
                  else if (bend?.length === 2)
                    ctx.quadraticCurveTo(bend[0], bend[1], x, y);
                  else ctx.lineTo(x, y);
                  ctx.stroke();
                }
              : undefined
          }
          linkCanvasObjectMode={() => "after"}
          linkCanvasObject={(l, ctx, scale) => {
            const a = l.source as Node,
              b = l.target as Node;
            if (a.x === undefined || b.x === undefined) return;
            const radius = nodeRadius(b);
            const arrow = linkArrow(
              { x: a.x, y: a.y ?? 0 },
              { x: b.x, y: b.y ?? 0 },
              radius + 0.5 / scale,
              l.__controlPoints,
            );
            if (arrow) {
              ctx.save();
              ctx.translate(arrow.x, arrow.y);
              ctx.rotate(arrow.angle);
              ctx.beginPath();
              ctx.moveTo(0, 0);
              ctx.lineTo(-5 * unit(), -2 * unit());
              ctx.lineTo(-5 * unit(), 2 * unit());
              ctx.closePath();
              ctx.fillStyle = relationshipColor(l);
              ctx.fill();
              ctx.restore();
            }
            if (!schema && scale < 0.85) return;
            if (offRoute(l.entity.id, (l.entity as ViewEntity).memberEdges))
              return;
            const midpoint = linkMidpoint(
              { x: a.x, y: a.y ?? 0 },
              { x: b.x, y: b.y ?? 0 },
              l.__controlPoints,
            );
            edgeLabels.current.push(
              schema
                ? {
                    text: l.entity.label,
                    x: midpoint.x,
                    y: midpoint.y,
                    count: l.entity.schemaCount,
                    side: countSide(
                      { x: a.x, y: a.y ?? 0 },
                      { x: b.x, y: b.y ?? 0 },
                      l.__controlPoints,
                    ),
                  }
                : {
                    text: l.entity.label,
                    x: midpoint.x,
                    y: midpoint.y - 5 / scale,
                  },
            );
          }}
        />
      )}
      {rectangle && (
        <div
          className="graph-selection-rectangle"
          style={{
            left: Math.min(rectangle.start.x, rectangle.end.x),
            top: Math.min(rectangle.start.y, rectangle.end.y),
            width: Math.abs(rectangle.start.x - rectangle.end.x),
            height: Math.abs(rectangle.start.y - rectangle.end.y),
          }}
        />
      )}
      {selectionMode ? (
        <div className="canvas-notice" role="status">
          Drag a box around records
          <span>·</span>Shift adds<span>·</span>Esc cancels
        </div>
      ) : (
        notice && <div className="canvas-notice">{notice}</div>
      )}
      {onMap && mapView.tray.length > 0 && (
        <details className="map-tray" data-popup>
          <summary>Not on map · {mapView.tray.length.toLocaleString()}</summary>
          <p className="small muted">
            No valid latitude and longitude. Choose the columns in Schema →
            Appearance.
          </p>
          <ul>
            {mapView.tray.slice(0, trayShown).map((n) => {
              const members = n.group?.members;
              const chosen = members
                ? members.every((id) => selectedSet.has(id))
                : selected === n.id || selectedSet.has(n.id);
              return (
                <li key={n.id}>
                  <button
                    aria-pressed={chosen}
                    title={
                      members
                        ? "Click to select the group, double-click to list its records"
                        : undefined
                    }
                    // As on the canvas, a double-click expands a group into its records.
                    onDoubleClick={() => {
                      if (n.group) onToggleGroup?.(n.group.id);
                    }}
                    onClick={(event) => {
                      setMenu(null);
                      if (members) onMultiSelect?.(members);
                      else if (event.ctrlKey || event.metaKey || event.shiftKey)
                        onMultiSelect?.(
                          selectedSet.has(n.id)
                            ? selectedIds.filter((id) => id !== n.id)
                            : [...selectedIds, n.id],
                        );
                      else {
                        onMultiSelect?.([n.id]);
                        onSelect(n);
                      }
                    }}
                  >
                    <span className="map-tray-type">{n.label}</span>
                    {n.group ? String(n.key) : entityName(n, source)}
                  </button>
                </li>
              );
            })}
          </ul>
          {mapView.tray.length > trayShown && (
            <button
              className="map-tray-more"
              onClick={() => setTrayShown((n) => n + TRAY_PAGE)}
            >
              Show{" "}
              {Math.min(
                TRAY_PAGE,
                mapView.tray.length - trayShown,
              ).toLocaleString()}{" "}
              more ({(mapView.tray.length - trayShown).toLocaleString()} left)
            </button>
          )}
        </details>
      )}
      {menu && (
        <NodeActions
          fromHover={menu.fromHover ? dial.pointer() : undefined}
          x={menu.node && !menu.fromHover ? size.width / 2 : menu.x}
          y={menu.node && !menu.fromHover ? size.height / 2 : menu.y}
          title={
            selectionRing
              ? `Selection of ${selectedNodes.length}`
              : menu.node?.label || "Stage"
          }
          stage={!menu.node}
          onClose={() => setMenu(null)}
          queries={savedQueries.filter((q) =>
            menu.node
              ? !menu.node.group && q.nodeType === menu.node.label
              : !q.nodeType,
          )}
          onQuery={(q) => {
            onSavedQuery?.(q, menu.node);
            setMenu(null);
          }}
          actions={
            menu.node && !selectionRing
              ? [
                  {
                    id: "expand",
                    label: menu.node.group
                      ? menu.node.group.expanded
                        ? "Collapse"
                        : "Expand"
                      : expandedNodes.includes(menu.node.id)
                        ? "Collapse"
                        : "Expand",
                    symbol: "↔",
                    run: () => {
                      const n = menu.node!;
                      if (n.group) onToggleGroup?.(n.group.id);
                      else onExpand?.(n);
                      setMenu(null);
                    },
                  },
                  {
                    id: "links",
                    label: "Reveal links",
                    symbol: "⌁",
                    disabled: !!menu.node.group,
                    run: () => {
                      onExpand?.(menu.node!, true);
                      setMenu(null);
                    },
                  },
                  {
                    id: "neighbourhood",
                    label: "Neighbours",
                    symbol: "◎",
                    disabled: !!menu.node.group || !onNeighbourhood,
                    run: () => {
                      onNeighbourhood?.(menu.node!);
                      setMenu(null);
                    },
                  },
                  ...(onShowInEmbeddings &&
                  menu.node.table &&
                  embeddingTables?.has(menu.node.table)
                    ? [
                        {
                          id: "embeddings",
                          label: "Show in embeddings",
                          symbol: "⠿",
                          disabled: !!menu.node.group,
                          run: () => {
                            onShowInEmbeddings(menu.node!);
                            setMenu(null);
                          },
                        },
                      ]
                    : []),
                  ...pathActions,
                  {
                    id: "pin",
                    disabled: onMap,
                    hint: onMap
                      ? "Map positions come from latitude and longitude"
                      : undefined,
                    label: positions.current[positionScope]?.[menu.node.id]
                      ? "Unpin"
                      : "Pin",
                    symbol: "⌖",
                    run: () => pin(menu.node!),
                  },
                  {
                    id: "hide",
                    label:
                      hideIds.length > 1 ? `Hide · ${hideIds.length}` : "Hide",
                    symbol: "−",
                    run: () => {
                      onHide?.(hideIds);
                      setMenu(null);
                    },
                  },
                  {
                    id: "undo",
                    label: "Undo",
                    symbol: "↶",
                    disabled: !canUndo,
                    run: () => {
                      onUndo?.();
                      setMenu(null);
                    },
                  },
                ]
              : extraActions
          }
        />
      )}
      {!schema && !gesturesSeen && graph.nodes.length > 0 && (
        <div className="gesture-coach" role="note" aria-label="Graph gestures">
          <GestureList />
          <button
            className="primary"
            onClick={() => {
              setGesturesSeen(true);
              try {
                localStorage.setItem(GESTURES_SEEN, "1");
              } catch {
                /* the hint simply returns next time */
              }
            }}
          >
            Got it
          </button>
        </div>
      )}
      <div className="canvas-controls">
        {!schema && (
          <details className="canvas-help" data-popup>
            <summary title="Graph gestures" aria-label="Graph gestures">
              <FontAwesomeIcon icon={faCircleQuestion} />
            </summary>
            <div role="note" aria-label="Graph gestures">
              <strong>Graph gestures</strong>
              <GestureList />
            </div>
          </details>
        )}
        {!schema && (
          <button
            title="Rectangle selection (Ctrl + drag)"
            aria-label="Select with rectangle"
            aria-pressed={selectionMode === "box"}
            onClick={() => {
              setMenu(null);
              setSelectionMode((v) => (v === "box" ? null : "box"));
            }}
          >
            <FontAwesomeIcon icon={faObjectGroup} />
          </button>
        )}
        {!schema && !onMap && (
          <button
            title="Release all pinned positions"
            aria-label="Release all pins"
            onClick={() => {
              const pinned = Object.keys(
                positions.current[positionScope] ?? {},
              );
              const none: Positions = {};
              positions.current[positionScope] = none;
              emittedPins.current = { scope: positionScope, pins: none };
              onPositionsChange?.(none);
              localStorage.removeItem(`graph-layout:${positionScope}`);
              // Only user pins are released; the settled Force layout stays fixed.
              if (layout === "force") releaseLocally(pinned);
              else {
                for (const n of data.nodes) {
                  n.fx = undefined;
                  n.fy = undefined;
                }
                positionGroupMembers(data.nodes);
                api.current?.d3ReheatSimulation();
              }
            }}
          >
            <FontAwesomeIcon icon={faUnlock} />
          </button>
        )}
        {layout === "force" && (
          <button
            title="Re-layout: run the force layout again (pins stay)"
            aria-label="Re-layout"
            onClick={() => {
              setMenu(null);
              dragged.current = false;
              setRelayouts((n) => n + 1);
            }}
          >
            <FontAwesomeIcon icon={faArrowsRotate} />
          </button>
        )}
        <details className="layout-picker" data-popup>
          <summary title="Graph layout" aria-label="Graph layout">
            <FontAwesomeIcon icon={faLayerGroup} />
          </summary>
          <div>
            <span className="sidebar-label">LAYOUT</span>
            {(schema ? schemaLayouts : layouts).map((option) => (
              <button
                key={option}
                aria-label={`${option[0].toUpperCase() + option.slice(1)} layout`}
                aria-pressed={layout === option}
                onClick={(event) => {
                  setLayout(option);
                  onLayoutChange?.(option);
                  try {
                    localStorage.setItem(`graph-layout-mode:${scope}`, option);
                  } catch {}
                  event.currentTarget
                    .closest("details")
                    ?.removeAttribute("open");
                }}
              >
                <strong>{option[0].toUpperCase() + option.slice(1)}</strong>
                <small>
                  {option === "force"
                    ? "Follow natural connections"
                    : option === "tree"
                      ? "Arrange a spanning forest"
                      : option === "sequence"
                        ? "Arrange in result order"
                        : option === "chord"
                          ? "Arrange around a circle"
                          : "Place records at their coordinates"}
                </small>
              </button>
            ))}
          </div>
        </details>
        <button
          className="zoom-group-start"
          title="Fit graph"
          aria-label="Fit graph"
          onClick={() => fitGraph(reduced ? 0 : 300)}
        >
          <FontAwesomeIcon icon={faExpand} />
        </button>
        <button
          title="Zoom in"
          aria-label="Zoom in"
          onClick={() =>
            api.current?.zoom((api.current.zoom() ?? 1) * 1.3, 200)
          }
        >
          +
        </button>
        <button
          title="Zoom out"
          aria-label="Zoom out"
          onClick={() =>
            api.current?.zoom((api.current.zoom() ?? 1) / 1.3, 200)
          }
        >
          −
        </button>
      </div>
    </div>
  );
}
