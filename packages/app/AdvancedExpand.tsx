import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import type {
  CompiledExpansion,
  Entity,
  ExpansionEdge,
  ExpansionFilter,
  ExpansionNode,
  ExpansionPattern,
  Field,
  Graph,
  QueryParameter,
  QueryResult,
  Source,
} from "./types";
import { GraphCanvas } from "./GraphCanvas";
import { iconFor, typeStyle } from "./appearance";
import { valueEntries, valuePath } from "./value-presentation";
import {
  clearAnchor,
  patternPositions,
  patternKeyAction,
  removableEdge,
  removeBranch,
  selectedPreviewGraph,
} from "./advanced-expand-model";
import { ErrorText } from "./ErrorText";

export interface ExpandStart {
  kind: "node" | "relationship";
  label: string;
  entityId?: string;
  name?: string;
}

export interface AdvancedExpandProps {
  source: Source;
  theme: "light" | "dark";
  nodeLimit: number;
  nodeDistance?: number;
  start?: ExpandStart;
  onClose: () => void;
  onCompile: (pattern: ExpansionPattern) => Promise<CompiledExpansion>;
  onPreview: (compiled: CompiledExpansion) => Promise<QueryResult>;
  onAdd: (graph: Graph) => { nodes: number; edges: number; limited: boolean };
  onLoadQuery: (compiled: CompiledExpansion) => void;
  onSaveQuery?: (compiled: CompiledExpansion) => void;
}

function initialPattern(
  source: Source,
  start: ExpandStart | undefined,
  limit: number,
): ExpansionPattern {
  const mapping = source.mapping;
  if (
    start?.kind === "node" &&
    mapping?.nodes.some((node) => node.label === start.label)
  )
    return {
      nodes: [{ id: "n0", label: start.label, entityId: start.entityId }],
      edges: [],
      filters: [],
      limit,
    };
  const relation =
    start?.kind === "relationship"
      ? mapping?.edges.find((edge) => edge.label === start.label)
      : undefined;
  if (relation)
    return {
      nodes: [
        { id: "n0", label: relation.sourceType },
        { id: "n1", label: relation.targetType },
      ],
      edges: [
        {
          id: "e0",
          from: "n0",
          to: "n1",
          label: relation.label,
          direction: "out",
          entityId: start?.entityId,
        },
      ],
      filters: [],
      limit,
    };
  return { nodes: [], edges: [], filters: [], limit };
}

function fieldType(field: Field): QueryParameter["type"] | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(field.name)) return null;
  const type = field.dataType.toLowerCase();
  if (/^(u?int)(8|16|32|64)/.test(type)) return "integer";
  if (type.startsWith("float")) return "number";
  if (type.includes("bool")) return "boolean";
  if (type.includes("utf8") || type.includes("string")) return "string";
  return null;
}

function fieldsFor(
  source: Source,
  selected: ExpansionNode | ExpansionEdge | undefined,
): Field[] {
  if (!selected) return [];
  const mapping = source.mapping;
  const table =
    "from" in selected
      ? mapping?.edges.find((edge) => edge.label === selected.label)?.table
      : mapping?.nodes.find((node) => node.label === selected.label)?.table;
  return source.tables.find((item) => item.name === table)?.fields ?? [];
}

function PatternCanvas({
  pattern,
  source,
  selected,
  onSelect,
  onAddHop,
  startName,
  onClearAnchor,
  onRemove,
}: {
  pattern: ExpansionPattern;
  source: Source;
  selected: string | null;
  onSelect: (id: string) => void;
  onAddHop: (id: string) => void;
  startName?: string;
  onClearAnchor: (id: string) => void;
  onRemove: (edge: ExpansionEdge) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const zoomRef = useRef(1);
  const drag = useRef<{
    x: number;
    y: number;
    left: number;
    top: number;
  } | null>(null);
  const [zoom, setZoom] = useState(1);
  const positions = patternPositions(pattern);
  const width = Math.max(
    400,
    ...Object.values(positions).map(({ x }) => x + 190),
  );
  const height = Math.max(
    240,
    ...Object.values(positions).map(({ y }) => y + 60),
  );
  useLayoutEffect(() => {
    const viewport = scroller.current;
    const item = viewport?.querySelector<HTMLElement>(
      ".advanced-expand-pattern-node.selected, .advanced-expand-pattern-edge.selected",
    );
    if (!viewport || !item) return;
    const left = item.offsetLeft * zoom;
    const right = (item.offsetLeft + item.offsetWidth) * zoom;
    if (right > viewport.scrollLeft + viewport.clientWidth - 24)
      viewport.scrollLeft = right - viewport.clientWidth + 24;
    else if (left < viewport.scrollLeft + 24)
      viewport.scrollLeft = Math.max(0, left - 24);
  }, [pattern, selected, zoom]);
  function changeZoom(next: number, x?: number, y?: number) {
    const viewport = scroller.current;
    if (!viewport) return;
    const clamped = Math.max(0.1, Math.min(2, next));
    const anchorX = x ?? viewport.clientWidth / 2;
    const anchorY = y ?? viewport.clientHeight / 2;
    const centerX = (viewport.scrollLeft + anchorX) / zoomRef.current;
    const centerY = (viewport.scrollTop + anchorY) / zoomRef.current;
    zoomRef.current = clamped;
    setZoom(clamped);
    requestAnimationFrame(() => {
      viewport.scrollLeft = centerX * clamped - anchorX;
      viewport.scrollTop = centerY * clamped - anchorY;
    });
  }
  useEffect(() => {
    const viewport = scroller.current;
    if (!viewport) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        viewport.scrollLeft += event.deltaX || event.deltaY;
        return;
      }
      const distance =
        event.deltaY *
        (event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? viewport.clientHeight
            : 1);
      const rect = viewport.getBoundingClientRect();
      changeZoom(
        zoomRef.current * Math.exp(-distance * 0.0015),
        event.clientX - rect.left,
        event.clientY - rect.top,
      );
    };
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => viewport.removeEventListener("wheel", wheel);
  }, []);
  return (
    <div className="advanced-expand-pattern-viewport">
      <div
        className="advanced-expand-pattern-controls"
        aria-label="Pattern zoom"
      >
        <button
          type="button"
          onClick={() => changeZoom(zoomRef.current - 0.2)}
          disabled={zoom <= 0.1}
          aria-label="Zoom out pattern"
        >
          −
        </button>
        <span>{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          onClick={() => changeZoom(zoomRef.current + 0.2)}
          disabled={zoom >= 2}
          aria-label="Zoom in pattern"
        >
          +
        </button>
        <button
          type="button"
          onClick={() =>
            changeZoom(
              Math.min(
                1,
                scroller.current!.clientWidth / width,
                scroller.current!.clientHeight / height,
              ),
            )
          }
          aria-label="Fit pattern"
        >
          Fit
        </button>
      </div>
      <div
        className="advanced-expand-pattern-scroll"
        ref={scroller}
        role="region"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          const action = patternKeyAction(event.code);
          if (!action) return;
          event.preventDefault();
          if (action === "in") changeZoom(zoomRef.current + 0.2);
          else if (action === "out") changeZoom(zoomRef.current - 0.2);
          else if (action === "fit")
            changeZoom(
              Math.min(
                1,
                event.currentTarget.clientWidth / width,
                event.currentTarget.clientHeight / height,
              ),
            );
          else {
            event.currentTarget.scrollLeft +=
              action === "left" ? -80 : action === "right" ? 80 : 0;
            event.currentTarget.scrollTop +=
              action === "up" ? -80 : action === "down" ? 80 : 0;
          }
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || (event.target as Element).closest("button"))
            return;
          event.currentTarget.focus();
          drag.current = {
            x: event.clientX,
            y: event.clientY,
            left: event.currentTarget.scrollLeft,
            top: event.currentTarget.scrollTop,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          event.currentTarget.scrollLeft =
            drag.current.left - (event.clientX - drag.current.x);
          event.currentTarget.scrollTop =
            drag.current.top - (event.clientY - drag.current.y);
        }}
        onPointerUp={(event) => {
          drag.current = null;
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        aria-label="Pattern canvas. Drag to pan, use the mouse wheel or plus and minus to zoom, and arrow keys or keypad 2, 4, 6, 8 to pan."
      >
        <div
          className="advanced-expand-pattern-extent"
          style={{ width: width * zoom, height: height * zoom }}
        >
          <div
            className="advanced-expand-pattern-tree"
            style={{ width, height, transform: `scale(${zoom})` }}
          >
            <svg width={width} height={height} aria-hidden="true">
              <defs>
                <marker
                  id="pattern-arrow"
                  markerWidth="8"
                  markerHeight="8"
                  refX="7"
                  refY="4"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M0 0 L8 4 L0 8 Z" fill="currentColor" />
                </marker>
                <marker
                  id="pattern-arrow-back"
                  markerWidth="8"
                  markerHeight="8"
                  refX="1"
                  refY="4"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M8 0 L0 4 L8 8 Z" fill="currentColor" />
                </marker>
              </defs>
              {pattern.edges.map((edge) => {
                const from = positions[edge.from],
                  to = positions[edge.to];
                if (!from || !to) return null;
                const x1 = from.x + 172,
                  x2 = to.x,
                  mid = (x1 + x2) / 2;
                return (
                  <path
                    key={edge.id}
                    d={`M${x1} ${from.y} C${mid} ${from.y} ${mid} ${to.y} ${x2 - 8} ${to.y}`}
                    className={selected === edge.id ? "selected" : ""}
                    markerEnd={
                      edge.direction === "out"
                        ? "url(#pattern-arrow)"
                        : undefined
                    }
                    markerStart={
                      edge.direction === "in"
                        ? "url(#pattern-arrow-back)"
                        : undefined
                    }
                  />
                );
              })}
            </svg>
            {pattern.edges.map((edge) => {
              const from = positions[edge.from],
                to = positions[edge.to];
              if (!from || !to) return null;
              return (
                <button
                  type="button"
                  key={edge.id}
                  className={`advanced-expand-pattern-edge ${selected === edge.id ? "selected" : ""}`}
                  style={{
                    left: (from.x + 172 + to.x) / 2,
                    top: (from.y + to.y) / 2,
                  }}
                  onClick={() => onSelect(edge.id)}
                  aria-pressed={selected === edge.id}
                  aria-label={`${edge.label}, ${edge.direction === "in" ? "incoming" : edge.direction === "out" ? "outgoing" : "either direction"}${edge.entityId ? ", selected relationship" : ""}`}
                  title="Select relationship to filter or remove branch"
                >
                  {edge.label}
                  {edge.entityId ? " · pinned" : ""}
                </button>
              );
            })}
            {pattern.nodes.map((node, index) => {
              const position = positions[node.id];
              if (!position) return null;
              const style = typeStyle(source, node.label);
              const removable = removableEdge(pattern, node.id);
              return (
                <div
                  key={node.id}
                  className={`advanced-expand-pattern-node ${selected === node.id ? "selected" : ""}`}
                  style={{
                    left: position.x,
                    top: position.y - 34,
                    borderColor: style.color,
                  }}
                >
                  <button
                    type="button"
                    className="advanced-expand-pattern-node-main"
                    onClick={() => onSelect(node.id)}
                    aria-pressed={selected === node.id}
                    aria-label={`${index === 0 ? "Start node" : "Node"} ${node.label}${node.entityId ? ", selected record" : ""}`}
                  >
                    <FontAwesomeIcon
                      icon={iconFor(style.icon)}
                      style={{ color: style.color }}
                    />
                    <span>
                      <strong>
                        {node.label}
                        {index === 0 && node.entityId && startName
                          ? ` · ${startName}`
                          : ""}
                      </strong>
                      <small>
                        {index === 0
                          ? "START"
                          : node.entityId
                            ? "PINNED"
                            : "NODE"}
                      </small>
                    </span>
                  </button>
                  {index === 0 && node.entityId && (
                    <button
                      type="button"
                      className="advanced-expand-pattern-node-add"
                      onClick={() => onClearAnchor(node.id)}
                      aria-label="Remove starting node"
                      title="Match every node of this type"
                    >
                      ×
                    </button>
                  )}
                  <button
                    type="button"
                    className="advanced-expand-pattern-node-add"
                    onClick={() => onAddHop(node.id)}
                    aria-label={`Add a hop from ${node.label}`}
                    title="Add a hop or branch"
                  >
                    +
                  </button>
                  {removable && (
                    <button
                      type="button"
                      className="advanced-expand-pattern-node-remove"
                      onClick={() => onRemove(removable)}
                      aria-label={`Remove ${removable.label} → ${node.label}`}
                      title="Remove this node and everything after it"
                    >
                      ×
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function operatorLabel(operator: ExpansionFilter["operator"]): string {
  return {
    eq: "=",
    ne: "≠",
    gt: ">",
    gte: "≥",
    lt: "<",
    lte: "≤",
    startsWith: "starts with",
    endsWith: "ends with",
    contains: "contains",
    isNull: "is null",
    isNotNull: "is not null",
  }[operator];
}

/** Schema-driven path builder. Only Preview runs a database query. */
export function AdvancedExpand({
  source,
  theme,
  nodeLimit,
  nodeDistance = 30,
  start,
  onClose,
  onCompile,
  onPreview,
  onAdd,
  onLoadQuery,
  onSaveQuery,
}: AdvancedExpandProps) {
  const dialog = useRef<HTMLElement>(null);
  const mapping = source.mapping;
  const [pattern, setPattern] = useState<ExpansionPattern>(() =>
    initialPattern(source, start, Math.min(50, nodeLimit)),
  );
  const [selected, setSelected] = useState<string | null>(() =>
    start?.kind === "relationship" ? "e0" : start ? "n0" : null,
  );
  const [type, setType] = useState(mapping?.nodes[0]?.label ?? "");
  const [search, setSearch] = useState("");
  const [compiled, setCompiled] = useState<CompiledExpansion | null>(null);
  const [cypherOpen, setCypherOpen] = useState(false);
  const [preview, setPreview] = useState<QueryResult | null>(null);
  const [previewSelection, setPreviewSelection] = useState<Entity | null>(null);
  const [canvasTab, setCanvasTab] = useState<"pattern" | "preview">("pattern");
  const [stageStatus, setStageStatus] = useState("");
  const [removed, setRemoved] = useState<{
    pattern: ExpansionPattern;
    selected: string | null;
    message: string;
  } | null>(null);
  const focusSelection = useRef(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const editGeneration = useRef(0);
  const active = useRef(true);
  const busy = useRef(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const selectedNode = pattern.nodes.find((node) => node.id === selected);
  const selectedEdge = pattern.edges.find((edge) => edge.id === selected);
  const selectedItem = selectedNode ?? selectedEdge;
  const fields = fieldsFor(source, selectedItem);
  const available = selectedNode
    ? (mapping?.edges ?? [])
        .flatMap((edge) => {
          const choices: Array<{
            edge: typeof edge;
            direction: ExpansionEdge["direction"];
            target: string;
          }> = [];
          if (edge.sourceType === selectedNode.label)
            choices.push({ edge, direction: "out", target: edge.targetType });
          if (
            edge.targetType === selectedNode.label &&
            edge.sourceType !== edge.targetType
          )
            choices.push({ edge, direction: "in", target: edge.sourceType });
          return choices;
        })
        .filter((item) =>
          `${item.edge.label} ${item.target}`
            .toLowerCase()
            .includes(search.toLowerCase()),
        )
    : [];
  const unsupported = fields.filter((field) => fieldType(field) === null);
  const editableFields = fields.filter((field) => fieldType(field) !== null);
  const filters = pattern.filters.filter(
    (filter) => filter.targetId === selected,
  );
  const invalidFilter = pattern.filters.some(
    (filter) =>
      !["isNull", "isNotNull"].includes(filter.operator) &&
      (filter.value === undefined ||
        (filter.value.type !== "string" && !filter.value.value.trim())),
  );
  useEffect(() => {
    active.current = true;
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => {
      active.current = false;
      if (opener && opener.isConnected) opener.focus();
    };
  }, []);
  // The × or Undo button that had focus is gone after a removal, so keep focus inside the dialog.
  useEffect(() => {
    if (!focusSelection.current) return;
    focusSelection.current = false;
    (
      dialog.current?.querySelector<HTMLElement>(
        ".advanced-expand-pattern-node.selected .advanced-expand-pattern-node-main, .advanced-expand-pattern-edge.selected",
      ) ?? dialog.current
    )?.focus();
  });

  function changePattern(next: ExpansionPattern) {
    editGeneration.current++;
    setPattern(next);
    setRemoved(null);
    setCompiled(null);
    setCypherOpen(false);
    setPreview(null);
    setPreviewSelection(null);
    setCanvasTab("pattern");
    setStageStatus("");
    setError("");
  }

  function addRelation(edge: (typeof available)[number]) {
    const nodeId = `n${crypto.randomUUID().replaceAll("-", "")}`;
    const edgeId = `e${crypto.randomUUID().replaceAll("-", "")}`;
    changePattern({
      ...pattern,
      nodes: [...pattern.nodes, { id: nodeId, label: edge.target }],
      edges: [
        ...pattern.edges,
        {
          id: edgeId,
          from: selectedNode!.id,
          to: nodeId,
          label: edge.edge.label,
          direction: edge.direction,
        },
      ],
    });
    setSelected(nodeId);
    setSearch("");
  }

  function addFilter() {
    const field = editableFields[0];
    if (!field || !selected) return;
    const type = fieldType(field)!;
    changePattern({
      ...pattern,
      filters: [
        ...pattern.filters,
        {
          targetId: selected,
          property: field.name,
          operator: "eq",
          value: { type, value: type === "boolean" ? "true" : "" },
        },
      ],
    });
  }

  function updateFilter(index: number, next: ExpansionFilter) {
    const targetIndexes = pattern.filters
      .map((filter, i) => (filter.targetId === selected ? i : -1))
      .filter((i) => i >= 0);
    const realIndex = targetIndexes[index];
    changePattern({
      ...pattern,
      filters: pattern.filters.map((filter, i) =>
        i === realIndex ? next : filter,
      ),
    });
  }

  async function generate(withPreview: boolean) {
    if (busy.current || pattern.nodes.length === 0 || invalidFilter) return;
    busy.current = true;
    const generation = editGeneration.current;
    setWorking(true);
    setError("");
    try {
      const next = await onCompile(pattern);
      if (!active.current || editGeneration.current !== generation) return;
      setCompiled(next);
      if (!withPreview) setCypherOpen(true);
      if (withPreview) {
        const result = await onPreview(next);
        if (!active.current || editGeneration.current !== generation) return;
        setPreview(result);
        setCanvasTab("preview");
      }
    } catch (cause) {
      if (active.current && editGeneration.current === generation)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      busy.current = false;
      if (active.current) setWorking(false);
    }
  }

  function remove(edge: ExpansionEdge) {
    const next = removeBranch(pattern, edge.id);
    const after = pattern.nodes.length - next.nodes.length - 1;
    const target = pattern.nodes.find((node) => node.id === edge.to)?.label;
    changePattern(next);
    setRemoved({
      pattern,
      selected,
      message: `Removed ${edge.label} → ${target}${after ? ` and ${after} ${after === 1 ? "node" : "nodes"} after it` : ""}.`,
    });
    setSelected(edge.from);
    focusSelection.current = true;
  }

  function stage(incoming: Graph) {
    const summary = onAdd(incoming);
    setStageStatus(
      `Staged ${summary.nodes} ${summary.nodes === 1 ? "node" : "nodes"} and ${summary.edges} ${summary.edges === 1 ? "relationship" : "relationships"}${summary.limited ? " · canvas limit reached" : ""}.`,
    );
  }

  return (
    <div
      className="advanced-expand-backdrop"
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <section
        className="advanced-expand"
        role="dialog"
        aria-modal="true"
        aria-label="Query Builder"
        ref={dialog}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
          if (
            (event.key === "Delete" || event.key === "Backspace") &&
            canvasTab === "pattern" &&
            !(event.target as HTMLElement).closest(
              "input, select, textarea, [contenteditable]",
            )
          ) {
            const edge = selected
              ? removableEdge(pattern, selected)
              : undefined;
            if (edge) {
              event.preventDefault();
              remove(edge);
            }
          }
          if (event.key !== "Tab") return;
          const controls = [
            ...(dialog.current?.querySelectorAll<HTMLElement>(
              'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])',
            ) ?? []),
          ];
          const first = controls[0],
            last = controls.at(-1);
          if (document.activeElement === dialog.current) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          } else if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <header className="advanced-expand-header">
          <div>
            <h2>Query Builder</h2>
            <p>Build paths from the loaded schema.</p>
          </div>
          <button
            type="button"
            aria-label="Close Query Builder"
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className="advanced-expand-body">
          <aside className="advanced-expand-builder">
            {pattern.nodes.length === 0 ? (
              <label>
                Start with a node type
                <select
                  value={type}
                  onChange={(event) => setType(event.target.value)}
                >
                  {(mapping?.nodes ?? []).map((node) => (
                    <option key={node.label}>{node.label}</option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!type}
                  onClick={() => {
                    changePattern({
                      ...pattern,
                      nodes: [{ id: "n0", label: type }],
                    });
                    setSelected("n0");
                  }}
                >
                  Start pattern
                </button>
              </label>
            ) : (
              <>
                <div className="advanced-expand-section-title">Add a hop</div>
                <p className="advanced-expand-help">
                  Select any node on the canvas to extend that path or start a
                  branch.
                </p>
                {selectedNode && (
                  <>
                    <strong className="advanced-expand-from">
                      From {selectedNode.label}
                    </strong>
                    <label>
                      Find connected types
                      <input
                        ref={searchInput}
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        placeholder="Search types or relationships"
                      />
                    </label>
                    <div className="advanced-expand-choices">
                      {available.map((item) => (
                        <button
                          type="button"
                          key={`${item.edge.label}:${item.direction}:${item.target}`}
                          onClick={() => addRelation(item)}
                        >
                          <strong>{item.edge.label}</strong>
                          <span>
                            {item.direction === "in" ? "←" : "→"} {item.target}
                          </span>
                        </button>
                      ))}
                      {available.length === 0 && (
                        <p>No mapped relationships from this type.</p>
                      )}
                    </div>
                  </>
                )}
                {selectedEdge && (
                  <>
                    <label>
                      Direction
                      <select
                        value={selectedEdge.direction}
                        onChange={(event) =>
                          changePattern({
                            ...pattern,
                            edges: pattern.edges.map((edge) =>
                              edge.id === selectedEdge.id
                                ? {
                                    ...edge,
                                    direction: event.target
                                      .value as ExpansionEdge["direction"],
                                  }
                                : edge,
                            ),
                          })
                        }
                      >
                        {pattern.nodes.find(
                          (node) => node.id === selectedEdge.from,
                        )?.label ===
                        pattern.nodes.find(
                          (node) => node.id === selectedEdge.to,
                        )?.label ? (
                          <>
                            <option value="out">Outgoing</option>
                            <option value="in">Incoming</option>
                            <option value="any">Any direction</option>
                          </>
                        ) : (
                          <option value={selectedEdge.direction}>
                            {selectedEdge.direction === "out"
                              ? "Outgoing"
                              : "Incoming"}
                          </option>
                        )}
                      </select>
                    </label>
                    {!selectedEdge.entityId && (
                      <button
                        type="button"
                        onClick={() => remove(selectedEdge)}
                      >
                        Remove branch
                      </button>
                    )}
                  </>
                )}
              </>
            )}
          </aside>
          <div className="advanced-expand-center">
            <div className="advanced-expand-canvas-label">
              <span>
                {pattern.edges.length}{" "}
                {pattern.edges.length === 1 ? "hop" : "hops"} ·{" "}
                {pattern.nodes.length}{" "}
                {pattern.nodes.length === 1 ? "node" : "nodes"}
              </span>
              <span className="advanced-expand-removed" role="status">
                {removed?.message}
                {removed && (
                  <button
                    type="button"
                    onClick={() => {
                      changePattern(removed.pattern);
                      setSelected(removed.selected);
                      focusSelection.current = true;
                    }}
                  >
                    Undo
                  </button>
                )}
              </span>
              {preview && (
                <div className="advanced-expand-canvas-tabs">
                  <button
                    type="button"
                    className={canvasTab === "pattern" ? "selected" : ""}
                    onClick={() => setCanvasTab("pattern")}
                    aria-pressed={canvasTab === "pattern"}
                  >
                    Pattern
                  </button>
                  <button
                    type="button"
                    className={canvasTab === "preview" ? "selected" : ""}
                    onClick={() => setCanvasTab("preview")}
                    aria-pressed={canvasTab === "preview"}
                  >
                    Graph preview
                  </button>
                </div>
              )}
            </div>
            <div className="advanced-expand-canvas">
              {canvasTab === "preview" && preview ? (
                preview.graph.nodes.length > 0 ? (
                  <GraphCanvas
                    graph={preview.graph}
                    source={source}
                    theme={theme}
                    selected={previewSelection?.id ?? null}
                    onSelect={setPreviewSelection}
                    nodeDistance={nodeDistance}
                  />
                ) : (
                  <p className="advanced-expand-empty">
                    No graph entities matched. Adjust the pattern or filters.
                  </p>
                )
              ) : pattern.nodes.length > 0 ? (
                <PatternCanvas
                  pattern={pattern}
                  source={source}
                  selected={selected}
                  onSelect={setSelected}
                  onAddHop={(id) => {
                    setSelected(id);
                    setCanvasTab("pattern");
                    searchInput.current?.focus();
                  }}
                  startName={start?.name}
                  onClearAnchor={(id) =>
                    changePattern(clearAnchor(pattern, id))
                  }
                  onRemove={remove}
                />
              ) : (
                <p className="advanced-expand-empty">
                  Choose a starting node class.
                </p>
              )}
            </div>
            {preview && canvasTab === "preview" && (
              <div className="advanced-expand-preview-info">
                <strong>
                  {preview.totalRows.toLocaleString()} results ·{" "}
                  {preview.graph.nodes.length} nodes ·{" "}
                  {preview.graph.edges.length} relationships
                </strong>
                {preview.truncated || preview.graph.truncated ? (
                  <span>Partial preview at current limit</span>
                ) : null}
                {previewSelection && (
                  <div className="advanced-expand-preview-details">
                    <strong>{previewSelection.label}</strong>
                    <button
                      type="button"
                      onClick={() =>
                        stage(
                          selectedPreviewGraph(preview.graph, previewSelection),
                        )
                      }
                    >
                      Stage selected
                    </button>
                    <dl>
                      {valueEntries(
                        previewSelection.properties,
                        20,
                      ).entries.map((entry) => (
                        <div key={valuePath(entry.path)}>
                          <dt>{valuePath(entry.path)}</dt>
                          <dd>
                            {entry.value === null
                              ? "null"
                              : Array.isArray(entry.value)
                                ? entry.value.map(String).join(", ")
                                : String(entry.value)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </div>
            )}
          </div>
          <aside className="advanced-expand-filters">
            <div className="advanced-expand-section-title">
              {selectedItem ? `Filters · ${selectedItem.label}` : "Filters"}
            </div>
            {!selectedItem ? (
              <p>Select an item in the pattern.</p>
            ) : (
              <>
                {filters.map((filter, index) => {
                  const field = editableFields.find(
                    (item) => item.name === filter.property,
                  );
                  const type = field ? fieldType(field)! : "string";
                  const options: ExpansionFilter["operator"][] =
                    type === "integer" || type === "number"
                      ? [
                          "eq",
                          "ne",
                          "gt",
                          "gte",
                          "lt",
                          "lte",
                          "isNull",
                          "isNotNull",
                        ]
                      : type === "string"
                        ? [
                            "eq",
                            "ne",
                            "startsWith",
                            "endsWith",
                            "contains",
                            "isNull",
                            "isNotNull",
                          ]
                        : ["eq", "ne", "isNull", "isNotNull"];
                  return (
                    <div
                      className="advanced-expand-filter"
                      key={`${filter.targetId}:${index}`}
                    >
                      <select
                        aria-label="Property"
                        value={filter.property}
                        onChange={(event) => {
                          const nextField = editableFields.find(
                            (item) => item.name === event.target.value,
                          )!;
                          const nextType = fieldType(nextField)!;
                          updateFilter(index, {
                            ...filter,
                            property: nextField.name,
                            operator: "eq",
                            value: {
                              type: nextType,
                              value: nextType === "boolean" ? "true" : "",
                            },
                          });
                        }}
                      >
                        {editableFields.map((item) => (
                          <option key={item.name} value={item.name}>
                            {item.name} · {item.dataType}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Operator"
                        value={filter.operator}
                        onChange={(event) => {
                          const operator = event.target
                            .value as ExpansionFilter["operator"];
                          updateFilter(index, {
                            ...filter,
                            operator,
                            value:
                              operator === "isNull" || operator === "isNotNull"
                                ? undefined
                                : (filter.value ?? {
                                    type,
                                    value: type === "boolean" ? "true" : "",
                                  }),
                          });
                        }}
                      >
                        {options.map((operator) => (
                          <option key={operator} value={operator}>
                            {operatorLabel(operator)}
                          </option>
                        ))}
                      </select>
                      {!["isNull", "isNotNull"].includes(filter.operator) &&
                        (type === "boolean" ? (
                          <select
                            aria-label="Value"
                            value={filter.value?.value ?? "true"}
                            onChange={(event) =>
                              updateFilter(index, {
                                ...filter,
                                value: { type, value: event.target.value },
                              })
                            }
                          >
                            <option value="true">true</option>
                            <option value="false">false</option>
                          </select>
                        ) : (
                          <input
                            aria-label="Value"
                            type={type === "number" ? "number" : "text"}
                            value={filter.value?.value ?? ""}
                            onChange={(event) =>
                              updateFilter(index, {
                                ...filter,
                                value: { type, value: event.target.value },
                              })
                            }
                            placeholder={
                              type === "integer"
                                ? "Whole number"
                                : type === "number"
                                  ? "Number"
                                  : "Text"
                            }
                          />
                        ))}
                      <button
                        type="button"
                        aria-label="Remove filter"
                        onClick={() =>
                          changePattern({
                            ...pattern,
                            filters: pattern.filters.filter(
                              (item) => item !== filter,
                            ),
                          })
                        }
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
                {filters.length > 0 && (
                  <small>All conditions must match.</small>
                )}
                <button
                  type="button"
                  disabled={editableFields.length === 0}
                  onClick={addFilter}
                >
                  + Add filter
                </button>
                {unsupported.length > 0 && (
                  <small>
                    Properties with unsupported types or names remain available
                    in the inspector, but cannot be filtered here.
                  </small>
                )}
              </>
            )}
          </aside>
        </div>
        <footer className="advanced-expand-footer">
          <label>
            Result limit{" "}
            <input
              type="number"
              min={1}
              max={5000}
              value={pattern.limit}
              onChange={(event) =>
                changePattern({
                  ...pattern,
                  limit: Math.max(
                    1,
                    Math.min(5000, Number(event.target.value) || 1),
                  ),
                })
              }
            />
          </label>
          {error && (
            <span className="advanced-expand-error" role="alert">
              <ErrorText message={error} />
            </span>
          )}
          {invalidFilter && (
            <span className="advanced-expand-error">
              Complete filter values before previewing.
            </span>
          )}
          {stageStatus && (
            <span className="advanced-expand-stage-status" role="status">
              {stageStatus}
            </span>
          )}
          <button
            type="button"
            disabled={working || !pattern.nodes.length || invalidFilter}
            onClick={() => void generate(false)}
          >
            Generate Cypher
          </button>
          <button
            type="button"
            disabled={working || !pattern.nodes.length || invalidFilter}
            onClick={() => void generate(true)}
          >
            {working ? "Working…" : "Generate preview"}
          </button>
          {compiled && (
            <details
              className="advanced-expand-cypher"
              open={cypherOpen}
              onToggle={(event) => setCypherOpen(event.currentTarget.open)}
            >
              <summary>Generated Cypher</summary>
              <pre>{compiled.query}</pre>
              <pre>{JSON.stringify(compiled.parameters, null, 2)}</pre>
              <button
                type="button"
                onClick={() => {
                  onLoadQuery(compiled);
                  onClose();
                }}
              >
                Load in editor
              </button>
              {onSaveQuery && (
                <button
                  type="button"
                  onClick={() => {
                    onSaveQuery(compiled);
                    onClose();
                  }}
                >
                  Save query…
                </button>
              )}
            </details>
          )}
          <button
            type="button"
            disabled={!preview || !preview.graph.nodes.length}
            onClick={() => stage(preview!.graph)}
          >
            Stage results
          </button>
        </footer>
      </section>
    </div>
  );
}
