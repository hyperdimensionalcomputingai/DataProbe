import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faArrowRight,
  faTable,
  faUnlock,
  type IconDefinition,
} from "@fortawesome/free-solid-svg-icons";
import { iconFor, typeStyle } from "./appearance";
import { treeLevels } from "./layouts";
import {
  schemaTables,
  type SchemaColumn,
  type SchemaTable,
} from "./schema-graph";
import type { Source } from "./types";

const WIDTH = 250,
  HEADER = 46,
  ROW = 22,
  COLUMN_GAP = 130,
  TABLE_GAP = 36,
  // Wide tables keep their key and endpoint rows and collapse the rest.
  COLUMN_LIMIT = 12;
type Point = { x: number; y: number };
type Box = Point & { table: SchemaTable; rows: SchemaColumn[]; hidden: number };

/** Key and endpoint columns stay visible, so every connection has a row to end on. */
export function visibleColumns(table: SchemaTable, expanded: boolean) {
  if (expanded || table.columns.length <= COLUMN_LIMIT)
    return { rows: table.columns, hidden: 0 };
  const linked = table.columns.filter((c) => c.key || c.references).length;
  let room = Math.max(0, COLUMN_LIMIT - linked);
  const rows = table.columns.filter((c) => c.key || c.references || room-- > 0);
  return { rows, hidden: table.columns.length - rows.length };
}

const height = (rows: number, hidden: number) =>
  HEADER + (rows + (hidden ? 1 : 0)) * ROW + 8;

/**
 * Tables in reading order: each connected group runs source node table → relationship
 * table → target node table from left to right, and groups stack downwards.
 */
export function tablePositions(
  tables: { name: string; height: number; role: SchemaTable["role"] }[],
  links: { from: { table: string }; to: { table: string }; end: string }[],
): Record<string, Point> {
  const edges = links.map((l) =>
    l.end === "source"
      ? { source: l.to.table, target: l.from.table }
      : { source: l.from.table, target: l.to.table },
  );
  const mapped = tables.filter((t) => t.role !== "unmapped");
  const neighbours = new Map(mapped.map((t) => [t.name, [] as string[]]));
  for (const e of edges) {
    neighbours.get(e.source)?.push(e.target);
    neighbours.get(e.target)?.push(e.source);
  }
  const positions: Record<string, Point> = {};
  const byName = new Map(tables.map((t) => [t.name, t]));
  const seen = new Set<string>();
  let top = 0;
  for (const start of mapped) {
    if (seen.has(start.name)) continue;
    const group = [start.name];
    seen.add(start.name);
    for (let i = 0; i < group.length; i++)
      for (const next of neighbours.get(group[i]) ?? [])
        if (!seen.has(next)) {
          seen.add(next);
          group.push(next);
        }
    const levels = treeLevels({
      nodes: group.map((id) => ({ id })),
      edges: edges.filter((e) => group.includes(e.source)),
    });
    const columns = new Map<number, number>();
    for (const name of group) {
      const level = levels.get(name) ?? 0,
        y = columns.get(level) ?? top;
      positions[name] = { x: level * (WIDTH + COLUMN_GAP), y };
      columns.set(level, y + byName.get(name)!.height + TABLE_GAP);
    }
    top = Math.max(...columns.values()) + TABLE_GAP;
  }
  // Unmapped tables have no connections, so they fill rows of four below the graph.
  const loose = tables.filter((t) => t.role === "unmapped");
  for (let i = 0; i < loose.length; i += 4) {
    const row = loose.slice(i, i + 4);
    row.forEach((t, j) => {
      positions[t.name] = { x: j * (WIDTH + COLUMN_GAP / 2), y: top };
    });
    top += Math.max(...row.map((t) => t.height)) + TABLE_GAP;
  }
  return positions;
}

/** Saved positions belong to one mapping; a changed mapping starts from the automatic layout. */
function readPositions(key: string, mapping: string): Record<string, Point> {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    return saved.mapping === mapping ? saved.positions : {};
  } catch {
    return {};
  }
}

function Icon({ icon, color }: { icon: IconDefinition; color: string }) {
  const [, h, , , d] = icon.icon;
  return (
    <path
      transform={`translate(12 9) scale(${14 / h})`}
      d={Array.isArray(d) ? d.join(" ") : d}
      fill={color}
    />
  );
}

const clip = (text: string, length: number) =>
  text.length > length ? text.slice(0, length - 1) + "…" : text;

/** An entity-relationship diagram of the validated mapping's tables, drawn as SVG. */
export function SchemaTables({
  source,
  scope,
  unmapped,
  selected,
  onSelect,
}: {
  source: Source;
  /** Saved positions are kept per project, source and table versions, like canvas pins. */
  scope: string;
  unmapped: boolean;
  selected: { kind: "type" | "relationship"; label: string } | null;
  onSelect: (kind: "type" | "relationship", label: string) => void;
}) {
  const { tables, links } = useMemo(
    () => schemaTables(source, unmapped),
    [source, unmapped],
  );
  const storageKey = `schema-tables:${scope}`,
    mapping = JSON.stringify(source.mapping);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [moved, setMoved] = useState(() => readPositions(storageKey, mapping));
  const [view, setView] = useState({ x: 40, y: 40, k: 1 });
  const [hover, setHover] = useState<string | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const viewRef = useRef(view),
    movedRef = useRef(moved),
    userMovedView = useRef(false);
  viewRef.current = view;
  movedRef.current = moved;

  const sized = tables.map((table) => {
    const { rows, hidden } = visibleColumns(
      table,
      expanded.includes(table.name),
    );
    return { table, rows, hidden, height: height(rows.length, hidden) };
  });
  const auto = useMemo(
    () =>
      tablePositions(
        sized.map((s) => ({
          name: s.table.name,
          role: s.table.role,
          height: s.height,
        })),
        links,
      ),
    // Expanding a table changes heights but should not reshuffle the diagram.
    [tables, links],
  );
  const boxes = new Map<string, Box>(
    sized.map((s) => [
      s.table.name,
      { ...s, ...(moved[s.table.name] ?? auto[s.table.name]) },
    ]),
  );

  function fit() {
    const element = container.current;
    if (!element?.clientWidth || !boxes.size) return;
    const all = [...boxes.values()];
    const minX = Math.min(...all.map((b) => b.x)),
      minY = Math.min(...all.map((b) => b.y)),
      maxX = Math.max(...all.map((b) => b.x + WIDTH)),
      maxY = Math.max(...all.map((b) => b.y + height(b.rows.length, b.hidden)));
    const k = Math.max(
      0.15,
      Math.min(
        1,
        (element.clientWidth - 60) / (maxX - minX),
        (element.clientHeight - 60) / (maxY - minY),
      ),
    );
    setView({
      k,
      x: (element.clientWidth - (maxX - minX) * k) / 2 - minX * k,
      y: (element.clientHeight - (maxY - minY) * k) / 2 - minY * k,
    });
  }
  useEffect(() => {
    if (!userMovedView.current) fit();
  }, [tables.length]);

  function zoom(factor: number, at?: Point) {
    userMovedView.current = true;
    const element = container.current;
    const v = viewRef.current;
    const p = at ?? {
      x: (element?.clientWidth ?? 0) / 2,
      y: (element?.clientHeight ?? 0) / 2,
    };
    const k = Math.min(3, Math.max(0.15, v.k * factor));
    setView({
      k,
      x: p.x - ((p.x - v.x) * k) / v.k,
      y: p.y - ((p.y - v.y) * k) / v.k,
    });
  }
  // A native listener, because React's wheel listener is passive and cannot stop page zoom.
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const r = element.getBoundingClientRect();
      zoom(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)), {
        x: event.clientX - r.left,
        y: event.clientY - r.top,
      });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  /** Drags the background to pan, or a table to move it; a press without movement is a click. */
  function drag(event: ReactPointerEvent, table?: string) {
    if (event.button !== 0) return;
    event.stopPropagation();
    const start = { x: event.clientX, y: event.clientY },
      origin = table
        ? { x: boxes.get(table)!.x, y: boxes.get(table)!.y }
        : view,
      k = view.k;
    let travelled = false,
      last: Record<string, Point> | null = null;
    const move = (e: PointerEvent) => {
      const dx = e.clientX - start.x,
        dy = e.clientY - start.y;
      travelled ||= Math.abs(dx) + Math.abs(dy) > 3;
      if (!travelled) return;
      if (table) {
        last = {
          ...movedRef.current,
          [table]: { x: origin.x + dx / k, y: origin.y + dy / k },
        };
        setMoved(last);
      } else {
        userMovedView.current = true;
        setView((v) => ({ ...v, x: origin.x + dx, y: origin.y + dy }));
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (last)
        try {
          localStorage.setItem(
            storageKey,
            JSON.stringify({ mapping, positions: last }),
          );
        } catch {
          /* Positions are a convenience when browser storage is unavailable. */
        }
      if (table && !travelled) select(boxes.get(table)!.table);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
  function select(table: SchemaTable) {
    if (table.role !== "unmapped")
      onSelect(table.role === "node" ? "type" : "relationship", table.label!);
  }
  function rowY(box: Box, column: string) {
    const index = box.rows.findIndex((c) => c.name === column);
    return box.y + HEADER + (Math.max(0, index) + 0.5) * ROW;
  }

  const hovered = links.find((l) => l.id === hover);
  return (
    <div
      className="graph-canvas schema-tables"
      ref={container}
      onPointerDown={(e) => drag(e)}
    >
      <svg width="100%" height="100%" role="img" aria-label="Table diagram">
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          {links.map((link) => {
            const a = boxes.get(link.from.table),
              b = boxes.get(link.to.table);
            if (!a || !b) return null;
            const y1 = rowY(a, link.from.column),
              y2 = rowY(b, link.to.column);
            // Leave from the side facing the other table; tables in one column loop out to the right.
            const same = Math.abs(a.x - b.x) < WIDTH,
              s1 = same || b.x > a.x ? 1 : -1,
              s2 = same ? 1 : -s1,
              x1 = a.x + (s1 > 0 ? WIDTH : 0),
              x2 = b.x + (s2 > 0 ? WIDTH : 0),
              bend = same ? 60 : Math.max(40, Math.abs(x2 - x1) / 2);
            const warned = link.warnings.length > 0;
            const curve = `M${x1} ${y1} C${x1 + s1 * bend} ${y1} ${x2 + s2 * bend} ${y2} ${x2} ${y2}`;
            // The line runs endpoint → key, but a relationship flows node → source column and target column → node.
            const [tx, ty, hx, hy, hs] =
              link.end === "source"
                ? [x2, y2, x1, y1, s1]
                : [x1, y1, x2, y2, s2];
            return (
              <g
                key={link.id}
                className={`erd-link${warned ? " warned" : ""}${hover === link.id ? " hovered" : ""}`}
                data-link={`${link.from.table}.${link.from.column}->${link.to.table}.${link.to.column}`}
                onPointerEnter={() => setHover(link.id)}
                onPointerLeave={() => setHover(null)}
              >
                <title>
                  {link.end === "source"
                    ? `${link.to.table}.${link.to.column} → ${link.from.table}.${link.from.column}`
                    : `${link.from.table}.${link.from.column} → ${link.to.table}.${link.to.column}`}
                  {link.warnings.map((w) => `\n${w.message}`).join("")}
                </title>
                <path className="erd-link-hit" d={curve} />
                <path className="erd-link-line" d={curve} />
                <circle className="erd-link-tail" cx={tx} cy={ty} r={3} />
                <path
                  className="erd-link-head"
                  d={`M${hx} ${hy} L${hx + hs * 11} ${hy - 5.5} L${hx + hs * 11} ${hy + 5.5} Z`}
                />
              </g>
            );
          })}
          {[...boxes.values()].map((box) => {
            const { table } = box;
            const style =
              table.role === "node" ? typeStyle(source, table.label!) : null;
            const isSelected =
              !!selected &&
              selected.label === table.label &&
              selected.kind ===
                (table.role === "node" ? "type" : "relationship");
            return (
              <g
                key={table.name}
                className={`erd-table ${table.role}${isSelected ? " selected" : ""}`}
                transform={`translate(${box.x} ${box.y})`}
                data-table={table.name}
                onPointerDown={(e) => drag(e, table.name)}
              >
                <rect
                  className="erd-body"
                  width={WIDTH}
                  height={height(box.rows.length, box.hidden)}
                  rx={6}
                />
                <g
                  className="erd-header"
                  role={table.role === "unmapped" ? undefined : "button"}
                  tabIndex={table.role === "unmapped" ? undefined : 0}
                  aria-label={
                    table.role === "unmapped"
                      ? undefined
                      : `Inspect ${table.label} (${table.name})`
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      select(table);
                    }
                  }}
                >
                  <title>{table.name}</title>
                  <rect
                    className="erd-header-band"
                    width={WIDTH}
                    height={HEADER}
                    rx={6}
                    style={style ? { fill: style.color + "30" } : undefined}
                  />
                  <Icon
                    icon={
                      style
                        ? iconFor(style.icon)
                        : table.role === "relationship"
                          ? faArrowRight
                          : faTable
                    }
                    color={style?.color ?? "currentColor"}
                  />
                  <text className="erd-name" x={34} y={20}>
                    {clip(table.name, 22)}
                  </text>
                  {table.rows !== null && (
                    <text className="erd-meta" x={WIDTH - 10} y={20}>
                      {table.rows.toLocaleString()} rows
                    </text>
                  )}
                  <text className="erd-detail" x={12} y={38}>
                    {clip(
                      table.role === "unmapped"
                        ? "Not in the mapping"
                        : table.label === table.name
                          ? (table.detail ?? "node type")
                          : [table.label, table.detail]
                              .filter(Boolean)
                              .join(" · "),
                      40,
                    )}
                  </text>
                </g>
                {box.rows.map((column, index) => {
                  const linked =
                    !!hovered &&
                    ((hovered.from.table === table.name &&
                      hovered.from.column === column.name) ||
                      (hovered.to.table === table.name &&
                        hovered.to.column === column.name));
                  return (
                    <g
                      key={column.name}
                      className={`erd-row${linked ? " linked" : ""}`}
                      transform={`translate(0 ${HEADER + index * ROW})`}
                    >
                      <title>
                        {`${column.name}: ${column.dataType}${column.nullable ? ", nullable" : ""}${column.key ? ", key" : ""}${column.references ? `, references ${column.references.table}.${column.references.column}` : ""}`}
                      </title>
                      <rect className="erd-row-bg" width={WIDTH} height={ROW} />
                      <text className="erd-badge" x={12} y={15}>
                        {column.key ? "⚿" : column.references ? "→" : ""}
                      </text>
                      <text
                        className={`erd-column${column.key ? " key" : ""}`}
                        x={30}
                        y={15}
                      >
                        {clip(column.name, 20)}
                      </text>
                      <text className="erd-type" x={WIDTH - 10} y={15}>
                        {clip(
                          (column.nested ? "nested " : "") +
                            column.dataType +
                            (column.nullable ? "?" : ""),
                          18,
                        )}
                      </text>
                    </g>
                  );
                })}
                {box.hidden > 0 && (
                  <g
                    className="erd-more"
                    role="button"
                    tabIndex={0}
                    transform={`translate(0 ${HEADER + box.rows.length * ROW})`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => setExpanded((e) => [...e, table.name])}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setExpanded((x) => [...x, table.name]);
                      }
                    }}
                  >
                    <rect className="erd-row-bg" width={WIDTH} height={ROW} />
                    <text x={30} y={15}>
                      +{box.hidden} columns
                    </text>
                  </g>
                )}
              </g>
            );
          })}
        </g>
      </svg>
      <div
        className="canvas-controls"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          title="Reset table positions"
          aria-label="Reset table positions"
          onClick={() => {
            setMoved({});
            setExpanded([]);
            try {
              localStorage.removeItem(storageKey);
            } catch {
              /* Nothing saved without storage. */
            }
          }}
        >
          <FontAwesomeIcon icon={faUnlock} />
        </button>
        <button
          className="zoom-group-start"
          title="Fit diagram"
          aria-label="Fit diagram"
          onClick={fit}
        >
          ⌖
        </button>
        <button title="Zoom in" aria-label="Zoom in" onClick={() => zoom(1.3)}>
          +
        </button>
        <button
          title="Zoom out"
          aria-label="Zoom out"
          onClick={() => zoom(1 / 1.3)}
        >
          −
        </button>
      </div>
    </div>
  );
}
