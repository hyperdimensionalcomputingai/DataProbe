// The embedding viewer: one table's vectors placed on their first three principal components, in 2D or
// 3D, coloured by a column. Selecting a point lists its nearest rows by cosine of the full vectors.
// The core holds the projection in memory only (docs/embedding-viewer.md).
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ForceGraph2D from "react-force-graph-2d";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faExpand,
  faLock,
  faLockOpen,
} from "@fortawesome/free-solid-svg-icons";
import { ErrorText, shownError, type ShownError } from "./ErrorText";
import type { EmbeddingPlot3DHandle, Plot3DNode } from "./EmbeddingPlot3D";
import {
  embeddingColumns,
  groupPalette,
  hexToRgb,
  pointScaleForCount,
  MAX_NAMES,
  nameAlpha,
} from "./embeddings";
import type { PropertyRule } from "./exploration";
import type { Entity, Source } from "./types";
import { escapeText } from "./local-work";
import { panOnRightDrag } from "./graph-interactions";
import { NodeActions } from "./NodeActions";

const EmbeddingPlot3D = lazy(() => import("./EmbeddingPlot3D")); // three.js is large; load it only for 3D

type PointData = {
  i: number[];
  name: string[];
  x: number[];
  y: number[];
  z: number[];
};
type Summary = {
  table: string;
  column: string;
  dimension: number;
  stored: string;
  label: string | null;
  total: number;
  loaded: number;
  skipped: number;
  sampled: boolean;
  budgetMib: number;
  explained: number[];
  colourable: string[];
  colourBy: string | null;
  textColumns?: string[];
  searchColumn?: string | null;
  keyColumn?: string | null;
  points: PointData;
};
type Point = {
  i: number | null;
  row: number;
  name: string;
  id: string | null;
  rank: number | null;
  x: number;
  y: number;
  z: number;
  loaded?: boolean;
};
type FindMatch = Point & {
  loaded: boolean;
  drawn: boolean;
  values: unknown[];
};
type FindResult = {
  total: number;
  shown: number;
  matches: FindMatch[];
  unloadedCapped: boolean;
  unindexed: string[];
};
type Suggestion = {
  i: number;
  row: number;
  value: string;
  name: string;
};
export interface EmbeddingFocusRequest {
  table: string;
  column?: string;
  condition: PropertyRule;
  nonce: number;
}
type Row = {
  point: Point;
  vector: {
    dimension: number;
    stored: string;
    norm: number;
    positive: number;
    first: number[];
  };
  nearest: (Point & { similarity: number })[];
};
type Groups = {
  column: string;
  values: string[];
  counts: number[];
  /** How many distinct values the column has; the legend lists at most twelve. */
  distinct: number;
  ranks: number[];
};

const EXTENT = 100; // drawn coordinates are scaled so the farthest point sits this far out
const DARK_STAGE = hexToRgb("#07080d"); // the dark stage colour that receded points fade toward
const number = (n: number) => n.toLocaleString();
const matchNodeId = (m: Pick<FindMatch, "i" | "row">): number =>
  m.i !== null && m.i !== undefined ? m.i : -(m.row + 1);
const pointNodeId = (p: Pick<Point, "i" | "row">): number =>
  p.i !== null && p.i !== undefined ? p.i : -(p.row + 1);
const formatCell = (v: unknown): string =>
  v === null || v === undefined ? "(null)" : String(v);

const rgba = ([r, g, b]: [number, number, number], a: number) =>
  `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;

const mixRgb = (
  a: [number, number, number],
  b: [number, number, number],
  t: number,
): [number, number, number] => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
/** Greys a point that isn't the selection or a neighbour, as the 3D shader does: two-thirds grey,
 * then 40% of the way to the canvas. */
const recede = (
  c: [number, number, number],
  canvas: [number, number, number],
): [number, number, number] => {
  const luma = c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114;
  return mixRgb(mixRgb([luma, luma, luma], c, 0.34), canvas, 0.4);
};

export function EmbeddingView({
  source,
  theme,
  rpc,
  onProperties,
  onShowInGraph,
  onOpenDemo,
  focusRequest,
}: {
  source: Source;
  theme: "light" | "dark";
  rpc: <T>(op: string, body?: Record<string, unknown>) => Promise<T>;
  onProperties: (entity: Entity) => void;
  onShowInGraph: (entity: Entity) => void;
  /** Opens the research demo, whose people have embeddings; absent when it isn't available. */
  onOpenDemo?: () => void;
  /** Optional jump request (e.g. from graph node "Show in embeddings"). */
  focusRequest?: EmbeddingFocusRequest;
}) {
  const columns = useMemo(() => embeddingColumns(source), [source]);
  const [choice, setChoice] = useState(0);
  const chosen = columns[choice] ?? columns[0];
  const [data, setData] = useState<Summary>();
  const [error, setError] = useState<ShownError>();
  const [opening, setOpening] = useState<string>();
  const [mode, setMode] = useState<"2d" | "3d">("2d");
  const [colourBy, setColourBy] = useState<string>("");
  const [colourLocked, setColourLocked] = useState(false);
  const colourLockedRef = useRef(colourLocked);
  colourLockedRef.current = colourLocked;
  const [groups, setGroups] = useState<Groups>();
  const [k, setK] = useState(10);
  const [selected, setSelected] = useState<number>();
  /** The point whose action ring is open; it closes when the selection moves on. */
  const [menu, setMenu] = useState<number>();
  const menuAnchor = useRef<HTMLDivElement>(null);
  const [row, setRow] = useState<Row>();
  /** The opened space the row was read from, so a row can't outlive its space. */
  const [rowOf, setRowOf] = useState<Summary>();
  const [rowError, setRowError] = useState<ShownError>();
  const [findOpen, setFindOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [searchColumn, setSearchColumn] = useState("");
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [suggestTotal, setSuggestTotal] = useState(0);
  const [conditions, setConditions] = useState<PropertyRule[]>([]);
  const [draftField, setDraftField] = useState("");
  const [draftOp, setDraftOp] = useState<PropertyRule["operator"]>("equals");
  const [draftValue, setDraftValue] = useState("");
  const [findResult, setFindResult] = useState<FindResult>();
  const [findOf, setFindOf] = useState<Summary>();
  const [findError, setFindError] = useState<ShownError>();
  const [finding, setFinding] = useState<string>();
  const [pendingFocus, setPendingFocus] = useState<number>();
  const findIdRef = useRef<string | undefined>(undefined);
  const handledNonceRef = useRef<number | undefined>(undefined);
  const activeSpaceRef = useRef<Summary | undefined>(undefined);
  activeSpaceRef.current = data;
  const box = useRef<HTMLDivElement>(null);
  const view = useRef<any>(null);
  const view3d = useRef<EmbeddingPlot3DHandle>(null);
  const hovered2d = useRef<number | null>(null);
  const hasFittedRef = useRef<Summary | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [tokens, setTokens] = useState({
    accent: "#f2b088",
    line: "#272730",
    muted: "#9c9ba8",
    text: "#f1f0ec",
    canvas: "#0a0a0d",
  });
  const target = chosen && { table: chosen.table, column: chosen.column };

  useEffect(() => {
    if (!chosen) return;
    const requestId = crypto.randomUUID();
    let current = true;
    setData(undefined);
    setGroups(undefined);
    setSelected(undefined);
    setError(undefined);
    setFindResult(undefined);
    setFindOf(undefined);
    setFindError(undefined);
    setSuggestions([]);
    setSuggestTotal(0);
    if (findIdRef.current) {
      void rpc("cancel", { requestId: findIdRef.current }).catch(() => {});
      findIdRef.current = undefined;
    }
    setFinding(undefined);
    setOpening(requestId);
    rpc<Summary>("embedding-open", { ...target, requestId })
      .then(
        (summary) => {
          if (!current) return;
          setData(summary);
          if (!colourLockedRef.current) setColourBy(summary.colourBy ?? "");
          const textCols = summary.textColumns ?? [];
          setSearchColumn(
            summary.searchColumn && textCols.includes(summary.searchColumn)
              ? summary.searchColumn
              : (textCols[0] ?? ""),
          );
          setDraftField((prev) =>
            prev && summary.colourable.includes(prev)
              ? prev
              : (summary.colourable[0] ?? ""),
          );
        },
        (e) => current && setError(shownError(e)),
      )
      .finally(() => current && setOpening(undefined));
    return () => {
      current = false;
      void rpc("cancel", { requestId }).catch(() => {});
      if (findIdRef.current) {
        void rpc("cancel", { requestId: findIdRef.current }).catch(() => {});
        findIdRef.current = undefined;
      }
    };
  }, [source.sessionId, chosen?.table, chosen?.column]);

  const activeColourBy =
    colourBy && data?.colourable.includes(colourBy) ? colourBy : "";

  useEffect(() => {
    if (!data || !activeColourBy) return setGroups(undefined);
    let current = true;
    rpc<Groups>("embedding-groups", {
      ...target,
      colourBy: activeColourBy,
    }).then(
      (g) => current && setGroups(g),
      (e) => current && setError(shownError(e)),
    );
    return () => {
      current = false;
    };
  }, [data, activeColourBy]);

  const activeFind = findResult && findOf === data ? findResult : undefined;
  const matchSet = useMemo(() => {
    if (!activeFind || activeFind.matches.length === 0) return undefined;
    return new Set(activeFind.matches.map(matchNodeId));
  }, [activeFind]);

  const focusPoint = (id: number) => {
    if (mode === "3d") {
      view3d.current?.focus(id);
      return;
    }
    const n = at.get(id);
    if (n && view.current) {
      view.current.centerAt(n.x, n.y, 400);
      view.current.zoom(Math.max(view.current.zoom(), 4), 400);
    }
  };

  const clearFind = () => {
    if (findIdRef.current) {
      void rpc("cancel", { requestId: findIdRef.current }).catch(() => {});
      findIdRef.current = undefined;
    }
    setFinding(undefined);
    setFindResult(undefined);
    setFindOf(undefined);
    setFindError(undefined);
    setSuggestions([]);
    setSuggestTotal(0);
    setConditions([]);
    setSearchText("");
  };

  const runFind = (rules: PropertyRule[]) => {
    if (!data || !target) return;
    if (rules.length === 0) {
      clearFind();
      return;
    }
    const space = data;
    if (findIdRef.current) {
      void rpc("cancel", { requestId: findIdRef.current }).catch(() => {});
    }
    const requestId = crypto.randomUUID();
    findIdRef.current = requestId;
    setFinding(requestId);
    setFindError(undefined);
    rpc<FindResult>("embedding-find", {
      ...target,
      conditions: rules,
      requestId,
    })
      .then(
        (res) => {
          if (findIdRef.current !== requestId) return;
          if (activeSpaceRef.current !== space) return;
          setFindResult(res);
          setFindOf(space);
          setSuggestions([]);
          setSuggestTotal(0);
          if (res.matches.length === 1) {
            const id = matchNodeId(res.matches[0]);
            setSelected(id);
            setMenu(undefined);
            setPendingFocus(id);
          }
        },
        (e) => {
          if (findIdRef.current !== requestId) return;
          if (activeSpaceRef.current !== space) return;
          setFindError(shownError(e));
        },
      )
      .finally(() => {
        if (findIdRef.current === requestId) {
          findIdRef.current = undefined;
          setFinding(undefined);
        }
      });
  };

  // Switch column when asked by "Show in embeddings" and run its condition once open.
  useEffect(() => {
    if (!focusRequest || handledNonceRef.current === focusRequest.nonce) return;
    const idx = columns.findIndex(
      (c) =>
        c.table === focusRequest.table &&
        (!focusRequest.column || c.column === focusRequest.column),
    );
    if (idx < 0) return;
    if (idx !== choice) {
      setChoice(idx);
      return;
    }
    if (!data || data.table !== focusRequest.table) return;
    if (focusRequest.column && data.column !== focusRequest.column) return;
    handledNonceRef.current = focusRequest.nonce;
    setFindOpen(true);
    setConditions([focusRequest.condition]);
    runFind([focusRequest.condition]);
  }, [focusRequest, columns, choice, data]);

  // Debounced quick-search suggestions over loaded rows only (no disk scan while typing).
  useEffect(() => {
    if (!data || !target || !searchColumn || !searchText.trim()) {
      setSuggestions([]);
      setSuggestTotal(0);
      return;
    }
    let current = true;
    const space = data;
    const timer = window.setTimeout(() => {
      rpc<{ column: string; suggestions: Suggestion[]; total: number }>(
        "embedding-suggest",
        { ...target, field: searchColumn, text: searchText },
      ).then(
        (res) => {
          if (!current || activeSpaceRef.current !== space) return;
          setSuggestions(res.suggestions);
          setSuggestTotal(res.total);
        },
        () => {},
      );
    }, 150);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [data, searchColumn, searchText]);

  // Escape clears active find highlights without disturbing the current selection.
  useEffect(() => {
    if (!activeFind) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && menu === undefined) {
        clearFind();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [activeFind, menu]);

  useEffect(() => {
    if (selected === undefined || !data) return setRow(undefined);
    let current = true;
    setRowError(undefined);
    const body =
      selected >= 0
        ? { ...target, i: selected, k }
        : { ...target, row: -selected - 1, k };
    rpc<Row>("embedding-nearest", body).then(
      (r) => {
        if (!current) return;
        setRow(r);
        setRowOf(data);
      },
      (e) => current && setRowError(shownError(e)),
    );
    return () => {
      current = false;
    };
  }, [data, selected, k, groups?.column]);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const readTokens = () => {
      const css = getComputedStyle(element);
      const token = (name: string) => css.getPropertyValue(name).trim();
      setTokens({
        accent:
          token("--accent") || (theme === "light" ? "#a45128" : "#f2b088"),
        line: token("--line") || (theme === "light" ? "#e2dfd8" : "#272730"),
        muted: token("--muted") || (theme === "light" ? "#5a5864" : "#9c9ba8"),
        text: token("--text") || (theme === "light" ? "#15141a" : "#f1f0ec"),
        canvas:
          token("--canvas") || (theme === "light" ? "#faf9f6" : "#0a0a0d"),
      });
    };
    // Read after the parent's theme effect updates :root[data-theme].
    readTokens();
    const raf = requestAnimationFrame(readTokens);
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [theme, data]);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(() =>
      setSize({ width: element.clientWidth, height: element.clientHeight }),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const near = useMemo(
    () =>
      new Set(
        (row?.nearest ?? [])
          .filter((n) => n.i !== null && n.i !== undefined)
          .map((n) => n.i as number),
      ),
    [row],
  );
  // Spokes join the selection to its neighbours, closest first; none while the next row loads.
  const spokes = useMemo(
    () =>
      row && pointNodeId(row.point) === selected
        ? row.nearest
            .filter((n) => n.i !== null && n.i !== undefined)
            .map((n) => n.i as number)
        : [],
    [row, selected],
  );
  const palette = groupPalette[theme];
  const graph = useMemo(() => {
    if (!data) return { nodes: [], links: [] };
    const p = data.points;
    const far = [p.x, p.y, p.z]
      .flat()
      .reduce((m, v) => Math.max(m, Math.abs(v)), 1e-9); // no spread: 75k arguments
    const scale = EXTENT / far;
    const node = (
      i: number,
      name: string,
      x: number,
      y: number,
      z: number,
      rank: number | null,
    ) => ({
      id: i,
      name,
      rank,
      fx: x * scale,
      fy: -y * scale,
      fz: z * scale,
      x: x * scale,
      y: -y * scale,
      z: z * scale,
    });
    const nodes = p.i.map((i, at) =>
      node(i, p.name[at], p.x[at], p.y[at], p.z[at], groups?.ranks[at] ?? null),
    );
    // The selection, its neighbours, and any matched rows are drawn even when skipped by the stride.
    const drawn = new Set(p.i);
    for (const q of row ? [row.point, ...row.nearest] : []) {
      const id = pointNodeId(q);
      if (!drawn.has(id)) {
        drawn.add(id);
        nodes.push(node(id, q.name, q.x, q.y, q.z, q.rank));
      }
    }
    if (activeFind) {
      for (const m of activeFind.matches) {
        const id = matchNodeId(m);
        if (!drawn.has(id)) {
          drawn.add(id);
          nodes.push(node(id, m.name, m.x, m.y, m.z, m.rank));
        }
      }
    }
    return { nodes, links: [] as object[] };
  }, [data, groups, row, activeFind]);

  const at = useMemo(
    () => new Map(graph.nodes.map((n) => [n.id, n])),
    [graph.nodes],
  );
  // Focus once the target node exists in `at` (handles newly added undrawn/unloaded matches).
  useEffect(() => {
    if (pendingFocus === undefined) return;
    if (mode === "3d") {
      view3d.current?.focus(pendingFocus);
      setPendingFocus(undefined);
      return;
    }
    if (at.has(pendingFocus)) {
      focusPoint(pendingFocus);
      setPendingFocus(undefined);
    }
  }, [pendingFocus, at, mode]);
  // 2D names are placed in this order: the selection, then its neighbours, then everything else.
  const byNameRank = useMemo(() => {
    const rank = (id: number) => (id === selected ? 0 : near.has(id) ? 1 : 2);
    return [...graph.nodes].sort((a, b) => rank(a.id) - rank(b.id));
  }, [graph.nodes, selected, near]);
  // The points' extent in graph units, for the zoom that Fit (zoomToFit with 36px padding) lands on.
  const extent = useMemo(() => {
    const xs = graph.nodes.map((n) => n.x),
      ys = graph.nodes.map((n) => n.y);
    return {
      width: Math.max(Math.max(...xs) - Math.min(...xs), 1e-9),
      height: Math.max(Math.max(...ys) - Math.min(...ys), 1e-9),
    };
  }, [graph.nodes]);

  const nodes3d = useMemo<Plot3DNode[]>(
    () =>
      graph.nodes.map((n) => ({
        id: n.id,
        name: n.name,
        x: n.x,
        // 2D canvas flips Y downward; Three.js Y points up so positive PCA-2 stays on top in both views.
        y: -n.y,
        z: n.z,
        color: !activeColourBy
          ? palette[0]
          : n.rank != null
            ? palette[n.rank % palette.length]
            : tokens.muted,
      })),
    [graph.nodes, activeColourBy, palette, tokens.muted],
  );

  // Keep the ring on its point while the view pans, zooms or turns.
  useLayoutEffect(() => {
    if (menu === undefined || menu !== selected) return;
    let frame = 0;
    let lastLeft = Number.NaN;
    let lastTop = Number.NaN;
    let lastVisible: boolean | null = null;
    const padX = 118;
    const padTop = 118;
    const padBottom = 118;
    const track = () => {
      const anchor = menuAnchor.current,
        stage = box.current;
      if (anchor?.parentElement && stage) {
        let pos: { x: number; y: number } | null = null;
        if (mode === "3d") pos = view3d.current?.screenPosition(menu) ?? null;
        else {
          const n = at.get(menu);
          if (n && view.current)
            pos = view.current.graph2ScreenCoords(n.x, n.y);
        }
        const outer = stage.getBoundingClientRect(),
          parent = anchor.parentElement.getBoundingClientRect();
        const inside =
          !!pos &&
          pos.x >= 0 &&
          pos.y >= 0 &&
          pos.x <= outer.width &&
          pos.y <= outer.height;
        if (inside !== lastVisible) {
          anchor.style.visibility = inside ? "visible" : "hidden";
          lastVisible = inside;
        }
        if (pos && inside) {
          const minX = Math.min(padX, outer.width / 2);
          const maxX = Math.max(outer.width - padX, minX);
          const minY = Math.min(padTop, outer.height / 2);
          const maxY = Math.max(outer.height - padBottom, minY);
          const clampedX = Math.min(Math.max(pos.x, minX), maxX);
          const clampedY = Math.min(Math.max(pos.y, minY), maxY);
          const left = Math.round(outer.left - parent.left + clampedX);
          const top = Math.round(outer.top - parent.top + clampedY);
          if (left !== lastLeft) {
            anchor.style.left = `${left}px`;
            lastLeft = left;
          }
          if (top !== lastTop) {
            anchor.style.top = `${top}px`;
            lastTop = top;
          }
        }
      }
      frame = requestAnimationFrame(track);
    };
    track();
    return () => cancelAnimationFrame(frame);
  }, [menu, selected, mode, at]);

  if (!columns.length)
    return (
      <div className="empty-state">
        <h2>No embeddings in this dataset yet</h2>
        <p>
          This view plots vector columns, such as hypervectors that encode your
          records, and finds each row's nearest neighbours. Add a column of
          fixed-size float lists with at least eight values, for example{" "}
          <code>FixedSizeList(10000 x Float32)</code>, to any table. Then choose{" "}
          <strong>Refresh source</strong> on the Schema page.
        </p>
        {onOpenDemo && (
          <>
            <p>
              To see one first, the research demo has an embedding for each
              person; choose Embeddings once it opens.
            </p>
            <div className="empty-actions">
              <button onClick={onOpenDemo}>Open the research demo</button>
            </div>
          </>
        )}
      </div>
    );

  const colour = (n: { id?: string | number; rank?: number | null }) => {
    if (selected !== undefined && n.id === selected) return tokens.accent;
    if (selected !== undefined && !near.has(n.id as number)) return tokens.line; // the rest recede
    if (!activeColourBy) return palette[0];
    // Every value gets a colour; past the palette's length they repeat.
    // TODO: past 8 values, vary each hue's tone (lighter/darker steps) per cycle instead of repeating it exactly.
    return n.rank != null ? palette[n.rank % palette.length] : tokens.muted;
  };
  const baseHue = (n: { rank?: number | null }) =>
    !activeColourBy
      ? palette[0]
      : n.rank != null
        ? palette[n.rank % palette.length]
        : tokens.muted;
  const radius2d = (id: number) => {
    const base = 2.45 * pointScaleForCount(graph.nodes.length);
    if (selected !== undefined && id === selected) return base * 1.62;
    if (hovered2d.current === id) return base * 1.32;
    if (selected !== undefined && near.has(id)) return base * 1.18;
    if (selected !== undefined) return base * 0.72;
    return base;
  };
  const pick = (id: number | undefined) => {
    setSelected(id);
    setMenu(id);
  };
  const fit = () =>
    mode === "3d" ? view3d.current?.fit() : view.current?.zoomToFit(400, 36);
  const zoomBy = (factor: number) =>
    mode === "3d"
      ? view3d.current?.zoom(factor)
      : view.current?.zoom(view.current.zoom() * factor, 200);
  const shared = {
    ref: view,
    graphData: graph,
    width: size.width,
    height: size.height,
    // The graph libraries render tooltip strings as HTML, so dataset text must be escaped.
    nodeLabel: (n: { id?: string | number }) =>
      escapeText((n as { name?: string }).name),
    nodeColor: colour,
    nodeVal: (n: { id?: string | number }) =>
      n.id === selected ? 12 : near.has(n.id as number) ? 4 : 1,
    nodeRelSize: 2,
    enableNodeDrag: false,
    cooldownTicks: 1,
    onEngineStop: () => {
      if (hasFittedRef.current === data) return;
      hasFittedRef.current = data ?? null;
      requestAnimationFrame(fit);
    },
    onNodeClick: (n: { id?: string | number }) => pick(n.id as number),
    onBackgroundClick: () => setSelected(undefined),
  };
  const entity = (p: Point): Entity | null =>
    p.id && data?.label
      ? {
          id: p.id,
          label: data.label,
          table: data.table,
          key: JSON.parse(p.id)[2],
          properties: {},
          source: null,
          target: null,
        }
      : null;
  const explained = data
    ? (data.explained.reduce((a, b) => a + b, 0) * 100).toFixed(1)
    : "";
  const selectedEntity = row && entity(row.point);
  const menuOpen = menu !== undefined && menu === selected && !!data;
  // The last row stays shown while the next one loads; the ring acts only on its own point's record.
  const menuRow =
    row && rowOf === data && pointNodeId(row.point) === menu ? row : undefined;
  const menuEntity = menuRow && entity(menuRow.point);
  const textColumns = data?.textColumns ?? [];
  const hasMatches = !!matchSet && matchSet.size > 0;

  return (
    <div className="embeddings">
      <div className="embedding-plot">
        <div className="embedding-controls">
          <label>
            Column
            <select
              value={choice}
              disabled={columns.length === 1}
              onChange={(e) => setChoice(Number(e.target.value))}
            >
              {columns.map((c, at) => (
                <option key={at} value={at}>
                  {c.table}.{c.column} · {c.dimension}-d
                </option>
              ))}
            </select>
          </label>
          <span
            className="button-group embedding-mode"
            role="group"
            aria-label="Projection dimensions"
          >
            {(["2d", "3d"] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={mode === option}
                onClick={() => {
                  hasFittedRef.current = null;
                  setMode(option);
                }}
              >
                {option.toUpperCase()}
              </button>
            ))}
          </span>
          {data && (
            <span className="embedding-colour-by">
              <label>
                Colour by
                <select
                  value={colourBy}
                  onChange={(e) => setColourBy(e.target.value)}
                >
                  <option value="">None</option>
                  {colourBy && !data.colourable.includes(colourBy) && (
                    <option value={colourBy} disabled>
                      {colourBy} (not in table)
                    </option>
                  )}
                  {data.colourable.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="embedding-lock"
                aria-pressed={colourLocked}
                aria-label={
                  colourLocked
                    ? "Unlock Colour by column"
                    : "Lock Colour by column"
                }
                title={
                  colourLocked
                    ? "Locked: keep Colour by when switching embedding columns"
                    : "Lock Colour by when switching embedding columns"
                }
                onClick={() => setColourLocked((locked) => !locked)}
              >
                <FontAwesomeIcon
                  icon={colourLocked ? faLock : faLockOpen}
                  fixedWidth
                />
              </button>
            </span>
          )}
          {data && (
            <details
              className="embedding-find"
              open={findOpen}
              onToggle={(e) => setFindOpen(e.currentTarget.open)}
            >
              <summary>
                Find points
                {activeFind
                  ? ` · ${number(activeFind.total)} ${activeFind.total === 1 ? "match" : "matches"}`
                  : ""}
              </summary>
              <div className="embedding-find-panel">
                {textColumns.length > 0 && (
                  <div className="embedding-find-quick">
                    <label>
                      Search in
                      <select
                        value={searchColumn}
                        onChange={(e) => setSearchColumn(e.target.value)}
                      >
                        {textColumns.map((col) => (
                          <option key={col} value={col}>
                            {col}
                          </option>
                        ))}
                      </select>
                    </label>
                    <input
                      type="search"
                      aria-label="Quick search"
                      placeholder={`Search ${searchColumn}… (Enter for whole table)`}
                      value={searchText}
                      onChange={(e) => setSearchText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && searchText.trim()) {
                          e.preventDefault();
                          const rule: PropertyRule = {
                            field: searchColumn,
                            operator: "contains",
                            value: searchText,
                          };
                          setConditions([rule]);
                          runFind([rule]);
                        }
                      }}
                    />
                    {suggestions.length > 0 && (
                      <ul
                        className="embedding-suggestions"
                        aria-label="Loaded row suggestions"
                      >
                        {suggestions.map((s) => (
                          <li key={s.i}>
                            <button
                              type="button"
                              className="link"
                              onClick={() => {
                                setSelected(s.i);
                                setSuggestions([]);
                                setSuggestTotal(0);
                                requestAnimationFrame(() => focusPoint(s.i));
                              }}
                            >
                              {s.name}
                              {s.value !== s.name && (
                                <span className="muted"> · {s.value}</span>
                              )}
                            </button>
                          </li>
                        ))}
                        {suggestTotal > suggestions.length && (
                          <li className="small muted">
                            {number(suggestTotal - suggestions.length)} more
                            loaded · press Enter to search the whole table
                          </li>
                        )}
                      </ul>
                    )}
                  </div>
                )}
                <div className="embedding-find-conditions">
                  <select
                    aria-label="Condition column"
                    value={draftField}
                    onChange={(e) => setDraftField(e.target.value)}
                  >
                    {data.colourable.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Condition operator"
                    value={draftOp}
                    onChange={(e) =>
                      setDraftOp(e.target.value as PropertyRule["operator"])
                    }
                  >
                    <option value="equals">Equals</option>
                    <option value="contains">Contains</option>
                    <option value="greater">Greater than</option>
                    <option value="less">Less than</option>
                    <option value="null">Is empty</option>
                  </select>
                  <input
                    aria-label="Condition value"
                    placeholder="Value"
                    disabled={draftOp === "null"}
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        e.key === "Enter" &&
                        draftField &&
                        conditions.length < 10
                      ) {
                        e.preventDefault();
                        const next = [
                          ...conditions,
                          {
                            field: draftField,
                            operator: draftOp,
                            value: draftValue,
                          },
                        ];
                        setConditions(next);
                        setDraftValue("");
                        runFind(next);
                      }
                    }}
                  />
                  <button
                    type="button"
                    disabled={!draftField || conditions.length >= 10}
                    onClick={() => {
                      setConditions([
                        ...conditions,
                        {
                          field: draftField,
                          operator: draftOp,
                          value: draftValue,
                        },
                      ]);
                      setDraftValue("");
                    }}
                  >
                    Add
                  </button>
                </div>
                {conditions.length > 0 && (
                  <div className="embedding-find-chips">
                    {conditions.map((r, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() =>
                          setConditions(conditions.filter((_, i) => i !== idx))
                        }
                      >
                        {r.field} {r.operator}{" "}
                        {r.operator === "null" ? "" : r.value} ×
                      </button>
                    ))}
                  </div>
                )}
                <div className="embedding-find-actions">
                  <button
                    type="button"
                    disabled={conditions.length === 0 || !!finding}
                    onClick={() => runFind(conditions)}
                  >
                    Find
                  </button>
                  {finding && (
                    <button
                      type="button"
                      onClick={() => void rpc("cancel", { requestId: finding })}
                    >
                      Cancel
                    </button>
                  )}
                  {(activeFind || conditions.length > 0 || searchText) && (
                    <button type="button" onClick={clearFind}>
                      Clear
                    </button>
                  )}
                </div>
                {findError && (
                  <div role="alert">
                    <ErrorText message={findError} />
                  </div>
                )}
                {activeFind && (
                  <div className="embedding-find-results">
                    <p className="small muted" role="status">
                      {number(activeFind.total)}{" "}
                      {activeFind.total === 1 ? "match" : "matches"}
                      {activeFind.total > activeFind.shown &&
                        ` · showing first ${number(activeFind.shown)}`}
                      {activeFind.unloadedCapped &&
                        " · some unloaded matches were omitted"}
                      {activeFind.unindexed.length > 0 &&
                        ` · no index on ${activeFind.unindexed.join(", ")} (single-column scan)`}
                    </p>
                    {activeFind.matches.length > 0 && (
                      <ul className="embedding-match-list">
                        {activeFind.matches.map((m) => {
                          const id = matchNodeId(m);
                          return (
                            <li key={m.row}>
                              <button
                                type="button"
                                className="link"
                                aria-current={
                                  selected === id ? "true" : undefined
                                }
                                onClick={() => {
                                  setSelected(id);
                                  setMenu(undefined);
                                  requestAnimationFrame(() => focusPoint(id));
                                }}
                              >
                                {m.name}
                              </button>
                              <span className="small muted">
                                {m.values.map(formatCell).join(" · ")}
                                {!m.loaded && " (loaded on demand)"}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            </details>
          )}
        </div>
        <p className="small muted embedding-status" role="status">
          {data && (
            <>
              {number(data.loaded)} {data.label ? `${data.label} ` : ""}rows ·{" "}
              {number(data.dimension)} dimensions · first three components
              explain {explained}% of the variance
              {data.sampled &&
                ` · an even sample of ${number(data.loaded)} of ${number(data.total)} rows fits in ${number(data.budgetMib)} MiB (Settings › Embedding memory)`}
              {data.points.i.length < data.loaded &&
                ` · drawing ${number(data.points.i.length)}; neighbours are searched among all loaded rows`}
              {data.skipped > 0 &&
                ` · ${number(data.skipped)} rows without a complete vector skipped`}
            </>
          )}
        </p>
        {groups && (
          <ul
            className="embedding-legend"
            aria-label={`Colours by ${groups.column}`}
          >
            {groups.values.map((value, at) => (
              <li key={value}>
                <i style={{ background: palette[at % palette.length] }} />
                {value}{" "}
                <span className="muted">{number(groups.counts[at])}</span>
              </li>
            ))}
            {groups.distinct > groups.values.length && (
              <li className="muted">
                + {number(groups.distinct - groups.values.length)} more values
              </li>
            )}
          </ul>
        )}
        <div
          ref={box}
          className="embedding-canvas"
          role="img"
          aria-label={`${chosen.table}.${chosen.column}: ${data?.points.i.length ?? 0} points on their first three principal components`}
        >
          {error ? (
            <div className="embedding-message" role="alert">
              <ErrorText message={error} />
            </div>
          ) : opening ? (
            <div className="embedding-message" role="status">
              Reading and projecting {chosen.table}.{chosen.column}…{" "}
              <button
                type="button"
                onClick={() => void rpc("cancel", { requestId: opening })}
              >
                Cancel
              </button>
            </div>
          ) : data && size.width > 0 ? (
            mode === "2d" ? (
              <div
                className={`embedding-2d-stage embedding-stage-${theme}`}
                onPointerDown={(e) => panOnRightDrag(e, view.current)}
                onContextMenu={(e) => e.preventDefault()}
              >
                <ForceGraph2D
                  {...shared}
                  backgroundColor="rgba(0, 0, 0, 0)"
                  onNodeHover={(n: { id?: string | number } | null) => {
                    hovered2d.current = n ? (n.id as number) : null;
                  }}
                  onRenderFramePre={(ctx, scale) => {
                    // Subtle polar dotted reference rings around the PCA origin, echoing the 3D floor.
                    const isLight = theme === "light";
                    const dotColor = isLight
                      ? "122, 115, 104"
                      : "157, 184, 224";
                    const dotR = Math.max(
                      0.85 / Math.sqrt(Math.max(scale, 0.3)),
                      0.45,
                    );
                    for (let ring = 1; ring <= 4; ring++) {
                      const rad = (EXTENT * 1.18 * ring) / 4;
                      const steps = 40 + ring * 20;
                      const alpha =
                        (isLight ? 0.22 : 0.2) * (1 - (ring / 4) * 0.55);
                      ctx.fillStyle = `rgba(${dotColor}, ${alpha.toFixed(3)})`;
                      for (let k = 0; k < steps; k++) {
                        const a = (k / steps) * Math.PI * 2;
                        ctx.beginPath();
                        ctx.arc(
                          Math.cos(a) * rad,
                          Math.sin(a) * rad,
                          dotR,
                          0,
                          Math.PI * 2,
                        );
                        ctx.fill();
                      }
                    }
                    // Spokes, drawn before the points so they sit underneath: tapered toward each
                    // neighbour, fading along their length and with the neighbour's rank.
                    const hub = spokes.length ? at.get(selected!) : undefined;
                    if (!hub) return;
                    const [ar, ag, ab] = hexToRgb(tokens.accent).map((c) =>
                      Math.round(c * 255),
                    );
                    const strength = isLight ? 0.5 : 0.46;
                    spokes.forEach((id, k) => {
                      const end = at.get(id);
                      if (!end) return;
                      const dx = end.x - hub.x,
                        dy = end.y - hub.y,
                        len = Math.hypot(dx, dy);
                      if (len < 1e-6) return;
                      const rank =
                        spokes.length > 1 ? k / (spokes.length - 1) : 0;
                      const alpha = strength * (1 - rank * 0.5);
                      // Perpendicular half-widths, in graph units for 1.5 and 0.6 screen pixels.
                      const nx = -dy / len / scale,
                        ny = dx / len / scale;
                      const gradient = ctx.createLinearGradient(
                        hub.x,
                        hub.y,
                        end.x,
                        end.y,
                      );
                      gradient.addColorStop(
                        0,
                        `rgba(${ar}, ${ag}, ${ab}, ${alpha})`,
                      );
                      gradient.addColorStop(
                        1,
                        `rgba(${ar}, ${ag}, ${ab}, ${alpha * 0.38})`,
                      );
                      ctx.fillStyle = gradient;
                      ctx.beginPath();
                      ctx.moveTo(hub.x + nx * 0.75, hub.y + ny * 0.75);
                      ctx.lineTo(end.x + nx * 0.3, end.y + ny * 0.3);
                      ctx.lineTo(end.x - nx * 0.3, end.y - ny * 0.3);
                      ctx.lineTo(hub.x - nx * 0.75, hub.y - ny * 0.75);
                      ctx.fill();
                    });
                  }}
                  nodeCanvasObjectMode={() => "replace"}
                  nodeCanvasObject={(n: any, ctx, scale) => {
                    const id = n.id as number;
                    const isSelected =
                      selected !== undefined && id === selected;
                    const isHovered = hovered2d.current === id;
                    const isMatch = hasMatches && matchSet!.has(id);
                    const isNear =
                      (selected !== undefined && near.has(id)) || isMatch;
                    const isReceded =
                      (selected !== undefined || hasMatches) &&
                      !isSelected &&
                      !isNear;
                    const r = radius2d(id);
                    const rgb = hexToRgb(baseHue(n));
                    const accentRgb = hexToRgb(tokens.accent);
                    const white: [number, number, number] = [1, 0.995, 0.98];
                    const dense = graph.nodes.length > 4000;

                    if (theme === "dark") {
                      // DARK MODE: luminous jewel orbs with soft radial glow halo & hot center.
                      const orbRgb = isSelected
                        ? mixRgb(white, accentRgb, 0.16)
                        : isReceded
                          ? recede(rgb, DARK_STAGE)
                          : rgb;
                      const haloR =
                        r *
                        (isSelected
                          ? 3.8
                          : isHovered
                            ? 3.2
                            : isNear
                              ? 3.0
                              : 2.6);
                      const haloAlpha = isSelected
                        ? 0.52
                        : isHovered
                          ? 0.42
                          : isNear
                            ? 0.34
                            : isReceded
                              ? 0.05
                              : 0.24;
                      if (!dense || !isReceded) {
                        const halo = ctx.createRadialGradient(
                          n.x,
                          n.y,
                          r * 0.15,
                          n.x,
                          n.y,
                          haloR,
                        );
                        halo.addColorStop(
                          0,
                          rgba(
                            mixRgb(orbRgb, white, isSelected ? 0.65 : 0.25),
                            haloAlpha,
                          ),
                        );
                        halo.addColorStop(0.45, rgba(orbRgb, haloAlpha * 0.42));
                        halo.addColorStop(1, rgba(orbRgb, 0));
                        ctx.fillStyle = halo;
                        ctx.beginPath();
                        ctx.arc(n.x, n.y, haloR, 0, Math.PI * 2);
                        ctx.fill();
                      }

                      const body = ctx.createRadialGradient(
                        n.x - r * 0.28,
                        n.y - r * 0.3,
                        r * 0.05,
                        n.x,
                        n.y,
                        r,
                      );
                      const coreAlpha = isReceded
                        ? 0.16
                        : isSelected
                          ? 1
                          : 0.95;
                      body.addColorStop(
                        0,
                        rgba(
                          mixRgb(orbRgb, white, isSelected ? 0.94 : 0.76),
                          coreAlpha,
                        ),
                      );
                      body.addColorStop(0.5, rgba(orbRgb, coreAlpha * 0.96));
                      body.addColorStop(
                        1,
                        rgba(
                          mixRgb(orbRgb, [0.04, 0.05, 0.08], 0.42),
                          coreAlpha * 0.9,
                        ),
                      );
                      ctx.fillStyle = body;
                      ctx.beginPath();
                      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
                      ctx.fill();
                    } else {
                      // LIGHT MODE: studio-lit translucent glass/ceramic beads with elevation shadow.
                      const bgRgb: [number, number, number] = [
                        0.957, 0.949, 0.925,
                      ];
                      const orbRgb = isSelected
                        ? accentRgb
                        : isReceded
                          ? recede(rgb, bgRgb)
                          : rgb;

                      // Soft downward elevation shadow.
                      if (!isReceded && (!dense || isSelected || isNear)) {
                        const shR = r * 1.45;
                        const sh = ctx.createRadialGradient(
                          n.x + r * 0.08,
                          n.y + r * 0.22,
                          r * 0.25,
                          n.x + r * 0.08,
                          n.y + r * 0.22,
                          shR,
                        );
                        sh.addColorStop(
                          0,
                          `rgba(28, 24, 20, ${isSelected ? 0.22 : 0.15})`,
                        );
                        sh.addColorStop(1, "rgba(28, 24, 20, 0)");
                        ctx.fillStyle = sh;
                        ctx.beginPath();
                        ctx.arc(
                          n.x + r * 0.08,
                          n.y + r * 0.22,
                          shR,
                          0,
                          Math.PI * 2,
                        );
                        ctx.fill();
                      }

                      // Refined crisp selection / hover halo ring.
                      if (isSelected || isHovered) {
                        const ringR = r * 1.48;
                        const ringCol = isSelected
                          ? accentRgb
                          : mixRgb(rgb, accentRgb, 0.35);
                        if (isSelected) {
                          const aura = ctx.createRadialGradient(
                            n.x,
                            n.y,
                            r * 0.9,
                            n.x,
                            n.y,
                            r * 2.05,
                          );
                          aura.addColorStop(0, rgba(ringCol, 0.22));
                          aura.addColorStop(1, rgba(ringCol, 0));
                          ctx.fillStyle = aura;
                          ctx.beginPath();
                          ctx.arc(n.x, n.y, r * 2.05, 0, Math.PI * 2);
                          ctx.fill();
                        }
                        ctx.strokeStyle = rgba(
                          ringCol,
                          isSelected ? 0.85 : 0.65,
                        );
                        ctx.lineWidth = Math.max(1.2 / scale, r * 0.11);
                        ctx.beginPath();
                        ctx.arc(n.x, n.y, ringR, 0, Math.PI * 2);
                        ctx.stroke();
                      }

                      // 3-point studio sphere gradient.
                      const alpha = isReceded ? 0.15 : 0.98;
                      const grad = ctx.createRadialGradient(
                        n.x - r * 0.34,
                        n.y - r * 0.34,
                        r * 0.06,
                        n.x,
                        n.y,
                        r,
                      );
                      grad.addColorStop(
                        0,
                        rgba(
                          mixRgb(orbRgb, white, isReceded ? 0.45 : 0.86),
                          alpha,
                        ),
                      );
                      grad.addColorStop(
                        0.28,
                        rgba(mixRgb(orbRgb, white, 0.22), alpha),
                      );
                      grad.addColorStop(0.78, rgba(orbRgb, alpha));
                      grad.addColorStop(
                        1,
                        rgba(mixRgb(orbRgb, [0.1, 0.09, 0.11], 0.36), alpha),
                      );
                      ctx.fillStyle = grad;
                      ctx.beginPath();
                      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
                      ctx.fill();
                    }
                  }}
                  nodePointerAreaPaint={(n: any, fill, ctx, scale) => {
                    ctx.fillStyle = fill;
                    ctx.beginPath();
                    ctx.arc(
                      n.x,
                      n.y,
                      radius2d(n.id as number) + 4 / Math.max(scale, 0.5),
                      0,
                      Math.PI * 2,
                    );
                    ctx.fill();
                  }}
                  onRenderFramePost={(ctx, scale) => {
                    // Draw labels on top of all orbs so text is never occluded.
                    const isLight = theme === "light";
                    const strokeCol = isLight
                      ? "rgba(250, 249, 246, 0.92)"
                      : "rgba(7, 8, 13, 0.88)";
                    const labelMain = isLight ? "#15141a" : "#f1f0ec";
                    const labelMuted = isLight ? "#5a5864" : "#9c9ba8";
                    // Boxes are compared in canvas pixels. The selection, then its neighbours, claim space
                    // first; a name that would overlap one already drawn is skipped, as in 3D.
                    const m = ctx.getTransform();
                    const px = m.a / scale; // canvas pixels per CSS pixel
                    // Other points are named by zoom over the fitted view, with the same rule as 3D.
                    const fitted = Math.min(
                      (size.width - 72) / extent.width,
                      (size.height - 72) / extent.height,
                    );
                    const others = nameAlpha(
                      scale / fitted,
                      selected !== undefined,
                    );
                    const placed: number[][] = [];
                    for (const n of byNameRank) {
                      if (placed.length >= MAX_NAMES) break;
                      const isSel = n.id === selected;
                      const named = isSel || near.has(n.id);
                      if (!named && others < 0.01) break; // the named points come first
                      const r = radius2d(n.id);
                      const fontSize = (isSel ? 12 : named ? 11 : 10) / scale;
                      ctx.font = `${isSel ? "600 " : ""}${fontSize}px system-ui, sans-serif`;
                      const y = n.y + r * (isSel ? 1.68 : 1.32) + 2.5 / scale;
                      const half = ctx.measureText(n.name).width / 2;
                      const padX = isSel ? 6 * px : 4 * px;
                      const padY = isSel ? 3 * px : 2 * px;
                      const x1 = m.a * (n.x - half) + m.e - padX;
                      const x2 = m.a * (n.x + half) + m.e + padX;
                      const y1 = m.d * y + m.f - padY;
                      const y2 = m.d * (y + fontSize) + m.f + padY;
                      if (
                        x2 < 0 ||
                        y2 < 0 ||
                        x1 > ctx.canvas.width ||
                        y1 > ctx.canvas.height ||
                        placed.some(
                          ([a, b, c, d]) =>
                            x1 < c && x2 > a && y1 < d && y2 > b,
                        )
                      )
                        continue;
                      placed.push([x1, y1, x2, y2]);
                      ctx.textAlign = "center";
                      ctx.textBaseline = "top";
                      ctx.lineWidth = 3 / scale;
                      ctx.lineJoin = "round";
                      ctx.strokeStyle = strokeCol;
                      const dialOpenOnOther = menu !== undefined && !isSel;
                      ctx.globalAlpha = dialOpenOnOther
                        ? named
                          ? 0.35
                          : others * 0.25
                        : named
                          ? 1
                          : others;
                      ctx.strokeText(n.name, n.x, y);
                      ctx.fillStyle = named ? labelMain : labelMuted;
                      ctx.fillText(n.name, n.x, y);
                    }
                    ctx.globalAlpha = 1;
                  }}
                />
              </div>
            ) : (
              <Suspense
                fallback={
                  <div className="embedding-message" role="status">
                    Loading 3D…
                  </div>
                }
              >
                <EmbeddingPlot3D
                  ref={view3d}
                  spaceKey={`${chosen.table}.${chosen.column}`}
                  nodes={nodes3d}
                  width={size.width}
                  height={size.height}
                  theme={theme}
                  accent={tokens.accent}
                  selected={selected}
                  near={near}
                  matches={matchSet}
                  spokes={spokes}
                  onSelect={pick}
                />
              </Suspense>
            )
          ) : null}
          {data && !error && !opening && (
            <div className="canvas-controls">
              <button
                type="button"
                title="Fit points"
                aria-label="Fit points"
                onClick={fit}
              >
                <FontAwesomeIcon icon={faExpand} />
              </button>
              <button
                type="button"
                title="Zoom in"
                aria-label="Zoom in"
                onClick={() => zoomBy(1.3)}
              >
                +
              </button>
              <button
                type="button"
                title="Zoom out"
                aria-label="Zoom out"
                onClick={() => zoomBy(1 / 1.3)}
              >
                −
              </button>
            </div>
          )}
        </div>
        {menuOpen && (
          <div ref={menuAnchor} className="embedding-menu-anchor">
            <NodeActions
              x={0}
              y={0}
              title={graph.nodes.find((n) => n.id === menu)?.name ?? "Point"}
              actions={[
                {
                  id: "explore",
                  label: "Explore graph",
                  symbol: "◎",
                  disabled: !menuEntity,
                  hint: !menuRow
                    ? "Reading the record"
                    : !menuEntity
                      ? "This table isn't a node type in the graph"
                      : undefined,
                  run: () => {
                    if (menuEntity) onShowInGraph(menuEntity);
                    setMenu(undefined);
                  },
                },
              ]}
              onClose={() => setMenu(undefined)}
              closeOnLeave
            />
          </div>
        )}
        <p className="small muted">
          {mode === "2d"
            ? "Drag or right-drag to pan, scroll to zoom; names appear as you zoom in. "
            : "Drag to orbit, right-drag to pan, scroll to zoom; zoom in while paused for names. "}
          Hover a point for its name; click it for its nearest neighbours and to
          explore it in the graph; click the background to clear.
        </p>
      </div>
      <aside className="embedding-inspector" aria-label="Selected row">
        {selected === undefined || !data ? (
          <>
            <h2>
              {chosen.table}.{chosen.column}
            </h2>
            {data && (
              <p className="muted">
                {number(data.dimension)} dimensions stored as {data.stored}.
                Similarity is the cosine of the full vectors, never of the
                projection.
              </p>
            )}
            <p className="muted">
              Click a point to see its nearest neighbours.
            </p>
          </>
        ) : rowError ? (
          <ErrorText message={rowError} />
        ) : !row ? (
          <p className="muted" role="status">
            Searching…
          </p>
        ) : (
          <>
            <h2>{row.point.name}</h2>
            {selectedEntity && (
              <div className="embedding-actions">
                <button
                  type="button"
                  onClick={() => onProperties(selectedEntity)}
                >
                  Properties
                </button>
                <button
                  type="button"
                  onClick={() => onShowInGraph(selectedEntity)}
                >
                  Show in graph
                </button>
              </div>
            )}
            <dl className="embedding-vector">
              <dt>Row</dt>
              <dd>{number(row.point.row)}</dd>
              <dt>Length</dt>
              <dd>{row.vector.norm.toFixed(3)}</dd>
              <dt>Positive share</dt>
              <dd>{row.vector.positive.toFixed(3)}</dd>
              <dt>Projected</dt>
              <dd>
                {[row.point.x, row.point.y, row.point.z]
                  .map((c) => c.toFixed(3))
                  .join(", ")}
              </dd>
              <dt>First values</dt>
              <dd className="embedding-values">
                {row.vector.first.map((v) => v.toFixed(3)).join(" ")}
              </dd>
            </dl>
            <div className="embedding-nearest-head">
              <h3>Nearest by cosine</h3>
              <label>
                K{" "}
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={k}
                  onChange={(e) =>
                    setK(
                      Math.min(100, Math.max(1, Number(e.target.value) || 1)),
                    )
                  }
                />
              </label>
            </div>
            <ol className="embedding-nearest">
              {row.nearest.map((n) => (
                <li key={n.row}>
                  <button
                    type="button"
                    className="link"
                    onClick={() => setSelected(pointNodeId(n))}
                  >
                    {n.name}
                  </button>
                  <span className="num">{n.similarity.toFixed(3)}</span>
                </li>
              ))}
            </ol>
          </>
        )}
      </aside>
    </div>
  );
}
