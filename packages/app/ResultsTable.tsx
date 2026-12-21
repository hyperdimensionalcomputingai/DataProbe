import { useEffect, useMemo, useRef, useState } from "react";
import { entityName } from "./appearance";
import { tableRows } from "./graph-data";
import type { PropertyRule } from "./exploration";
import type {
  Entity,
  Field,
  Graph,
  QueryResult,
  RecordsQuery,
  Source,
  Value,
} from "./types";
import {
  compareValues,
  formatColumnFilter,
  parseColumnFilter,
  pathSummary,
} from "./value-presentation";
import { ValueView } from "./ValueView";

export type ResultsTab = "records" | "nodes" | "edges";

const noRecordsQuery: RecordsQuery = { search: "", conditions: [], sort: null };
type Sort = { field: string; descending: boolean } | null;

/** The tab the table actually shows: Records needs a result, entity tabs need loaded nodes. */
export function shownTab(
  tab: ResultsTab,
  result: QueryResult | null,
  loaded: Graph,
): ResultsTab {
  if (!result) return tab === "records" ? "nodes" : tab;
  return tab !== "records" && !loaded.nodes.length ? "records" : tab;
}

/** Ascending, then descending, then unsorted. */
function nextSort(current: Sort, field: string): Sort {
  if (current?.field !== field) return { field, descending: false };
  return current.descending ? null : { field, descending: true };
}

function SortHeader({
  label,
  field,
  sort,
  onSort,
}: {
  label: string;
  field: string;
  sort: Sort;
  onSort: (sort: Sort) => void;
}) {
  const active = sort?.field === field;
  return (
    <button
      className="sort-header"
      aria-label={`Sort by ${label}`}
      aria-sort={
        active ? (sort.descending ? "descending" : "ascending") : undefined
      }
      onClick={() => onSort(nextSort(sort, field))}
    >
      {label}
      <span aria-hidden="true">
        {active ? (sort.descending ? " ▼" : " ▲") : ""}
      </span>
    </button>
  );
}

/**
 * A filter box that applies on Enter or when it loses focus. With `clear`, it empties after
 * applying, for filters that become shared conditions listed in the Filters menu.
 */
function ColumnFilterInput({
  label,
  value,
  clear = false,
  onApply,
}: {
  label: string;
  value: string;
  clear?: boolean;
  onApply: (text: string) => void;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const apply = () => {
    onApply(text);
    if (clear) setText("");
  };
  return (
    <input
      className="column-filter"
      aria-label={`Filter ${label}`}
      placeholder="Filter"
      title="Text, >n, <n, =value or null. Press Enter."
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") apply();
      }}
      onBlur={() => {
        if (text !== value) apply();
      }}
    />
  );
}

export function ResultsTable({
  source,
  result,
  graph,
  loaded,
  tab,
  onTab,
  page,
  onPage,
  onSelect,
  selectedRow,
  onInspectRow,
  rules,
  search,
  onAddRule,
}: {
  source: Source;
  result: QueryResult | null;
  /** The graph after the shared Find and Filters. */
  graph: Graph;
  /** The loaded graph before filtering, for counts and type choices. */
  loaded: Graph;
  tab: ResultsTab;
  onTab: (tab: ResultsTab) => void;
  page: number;
  /** Resolves false when the page read failed. */
  onPage: (page: number, records: RecordsQuery) => Promise<boolean> | void;
  onSelect: (e: Entity) => void;
  selectedRow: number | null;
  onInspectRow: (
    row: Record<string, Value>,
    number: number,
    fields: Field[],
  ) => void;
  /** The shared property conditions; table rows that have a filtered property must match it. */
  rules: PropertyRule[];
  /** The shared Find text; table rows must contain it themselves. */
  search: string;
  /** Adds a shared property condition, the same as the Filters menu. */
  onAddRule: (rule: PropertyRule) => void;
}) {
  const kind = shownTab(tab, result, loaded);
  const nodes = useMemo(
      () => tableRows(graph.nodes, rules, search),
      [graph, rules, search],
    ),
    edges = useMemo(
      () => tableRows(graph.edges, rules, search),
      [graph, rules, search],
    );
  const count = (shown: number, total: number) =>
    shown === total ? `${total}` : `${shown} of ${total}`;
  const tabs = (
    <div className="result-tabs">
      {result && (
        <button
          className={kind === "records" ? "selected" : ""}
          onClick={() => onTab("records")}
        >
          Records · {result.totalRows}
        </button>
      )}
      {loaded.nodes.length > 0 && (
        <>
          <button
            className={kind === "nodes" ? "selected" : ""}
            onClick={() => onTab("nodes")}
          >
            Nodes · {count(nodes.length, loaded.nodes.length)}
          </button>
          <button
            className={kind === "edges" ? "selected" : ""}
            onClick={() => onTab("edges")}
          >
            Relationships · {count(edges.length, loaded.edges.length)}
          </button>
        </>
      )}
    </div>
  );
  return (
    <div className="results">
      {tabs}
      {kind === "records" && result ? (
        <Records
          key={result.requestId}
          source={source}
          result={result}
          page={page}
          onPage={onPage}
          selectedRow={selectedRow}
          onInspectRow={onInspectRow}
        />
      ) : (
        <Entities
          key={kind}
          kind={kind === "edges" ? "edges" : "nodes"}
          source={source}
          entities={kind === "edges" ? edges : nodes}
          loaded={kind === "edges" ? loaded.edges : loaded.nodes}
          onSelect={onSelect}
          onAddRule={onAddRule}
        />
      )}
    </div>
  );
}

/** One row per loaded node or relationship. Picking a type gives each property its own column. */
function Entities({
  kind,
  source,
  entities,
  loaded,
  onSelect,
  onAddRule,
}: {
  kind: "nodes" | "edges";
  source: Source;
  entities: Entity[];
  loaded: Entity[];
  onSelect: (e: Entity) => void;
  onAddRule: (rule: PropertyRule) => void;
}) {
  const [picked, setPicked] = useState("");
  const [sort, setSort] = useState<Sort>(null);
  const [page, setPage] = useState(0);
  const types = useMemo(
    () => [...new Set(loaded.map((e) => e.label))].sort(),
    [loaded],
  );
  // Undo view or a new query can drop the picked type; then the table shows all types again.
  const type = types.includes(picked) ? picked : "";
  const properties = useMemo(() => {
    const keys = new Set<string>();
    for (const e of loaded)
      if (e.label === type) for (const key in e.properties) keys.add(key);
    return [...keys];
  }, [loaded, type]);
  const name = (e: Entity) => (e.source ? e.label : entityName(e, source));
  const rows = useMemo(() => {
    const name = (e: Entity) => (e.source ? e.label : entityName(e, source));
    const shown = type ? entities.filter((e) => e.label === type) : entities;
    if (!sort) return shown;
    const value = (e: Entity): Value | undefined =>
      sort.field === "name"
        ? name(e)
        : sort.field === "type"
          ? e.label
          : sort.field === "table"
            ? e.table
            : sort.field === "id"
              ? e.key
              : e.properties[sort.field.slice("property:".length)];
    return [...shown].sort((a, b) =>
      compareValues(value(a), value(b), sort.descending),
    );
  }, [entities, type, sort, source]);
  const maxPage = Math.max(0, Math.ceil(rows.length / 100) - 1);
  const safePage = Math.min(page, maxPage);
  const pageRows = rows.slice(safePage * 100, (safePage + 1) * 100);
  const header = (label: string, field: string) => (
    <SortHeader
      label={label}
      field={field}
      sort={sort}
      onSort={(next) => {
        setSort(next);
        setPage(0);
      }}
    />
  );
  return (
    <>
      <div className="result-summary">
        <label className="type-picker">
          Type{" "}
          <select
            aria-label={`${kind === "nodes" ? "Node" : "Relationship"} type`}
            value={type}
            onChange={(e) => {
              setPicked(e.target.value);
              setPage(0);
              if (sort?.field.startsWith("property:")) setSort(null);
            }}
          >
            <option value="">All types</option>
            {types.map((label) => (
              <option key={label}>{label}</option>
            ))}
          </select>
        </label>
        <small>
          {type
            ? "Sort by a column, or filter one to add a shared condition"
            : "Pick a type to see each property as a column"}
        </small>
      </div>
      <div className="table-scroll">
        <table className="entity-table">
          <thead>
            <tr>
              <th scope="col">{header("Name", "name")}</th>
              {!type && <th scope="col">{header("Type", "type")}</th>}
              {!type && <th scope="col">{header("Source table", "table")}</th>}
              <th scope="col">{header("ID", "id")}</th>
              {type ? (
                properties.map((key) => (
                  <th scope="col" key={key}>
                    {header(key, `property:${key}`)}
                    <ColumnFilterInput
                      label={key}
                      value=""
                      clear
                      onApply={(text) => {
                        const filter = parseColumnFilter(text);
                        if (filter) onAddRule({ field: key, ...filter });
                      }}
                    />
                  </th>
                ))
              ) : (
                <th scope="col">Properties</th>
              )}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((n) => (
              <tr key={n.id}>
                <td>
                  <button onClick={() => onSelect(n)}>{name(n)}</button>
                </td>
                {!type && <td>{n.label}</td>}
                {!type && <td>{n.table}</td>}
                <td>{String(n.key)}</td>
                {type ? (
                  properties.map((key) => (
                    <td key={key}>
                      <ValueView value={n.properties[key] ?? null} compact />
                    </td>
                  ))
                ) : (
                  <td>
                    <ValueView value={n.properties} compact />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && (
          <p className="muted padded">No {kind} in this view.</p>
        )}
      </div>
      {rows.length > 100 && (
        <div className="pagination">
          <span>
            Rows {safePage * 100 + 1}–
            {Math.min((safePage + 1) * 100, rows.length)} of {rows.length}
          </span>
          <button
            disabled={safePage === 0}
            onClick={() => setPage(safePage - 1)}
          >
            Previous
          </button>
          <button
            disabled={(safePage + 1) * 100 >= rows.length}
            onClick={() => setPage(safePage + 1)}
          >
            Next
          </button>
        </div>
      )}
    </>
  );
}

/** Retained query rows. Search, column filters and sort run in Rust over every retained row. */
function Records({
  source,
  result,
  page,
  onPage,
  selectedRow,
  onInspectRow,
}: {
  source: Source;
  result: QueryResult;
  page: number;
  onPage: (page: number, records: RecordsQuery) => Promise<boolean> | void;
  selectedRow: number | null;
  onInspectRow: (
    row: Record<string, Value>,
    number: number,
    fields: Field[],
  ) => void;
}) {
  // The query the user asked for, updated as each action happens. Each request carries all of
  // it, so an action taken while an earlier page read is still pending never drops that one.
  // ProbeApp stores the query object it was sent on the result, so identity tells which
  // request a page belongs to.
  const accepted = result.records ?? noRecordsQuery;
  const [records, setRecords] = useState(accepted);
  const [filterError, setFilterError] = useState("");
  const latestAccepted = useRef(accepted);
  latestAccepted.current = accepted;
  const intended = useRef(records),
    sent = useRef<RecordsQuery | null>(null),
    pending = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(pending.current), []);
  // Adopt an accepted page unless this table has sent a newer one, for example a page read
  // that started before the table was last mounted.
  useEffect(() => {
    if (sent.current && sent.current !== accepted) return;
    sent.current = null;
    intended.current = accepted;
    setRecords(accepted);
  }, [accepted]);
  const apply = (changes: Partial<RecordsQuery>, delay = 0) => {
    const next = { ...intended.current, ...changes };
    intended.current = sent.current = next;
    setFilterError("");
    setRecords(next);
    clearTimeout(pending.current);
    // A rejected read (for example an invalid condition) restores the query the rows belong to.
    const send = () =>
      Promise.resolve(onPage(0, next)).then((ok) => {
        if (ok !== false || sent.current !== next) return;
        sent.current = null;
        intended.current = latestAccepted.current;
        setRecords(latestAccepted.current);
        setFilterError("Filter could not be applied; previous rows kept.");
      });
    if (delay) pending.current = setTimeout(send, delay);
    else send();
  };
  // Paging waits until the rows shown belong to the latest search, filters and sort.
  const settled = records === accepted;
  const turnPage = (next: number) => onPage(next, intended.current);
  const matched = result.matchedRows ?? result.totalRows;
  const filtered =
    !!records.search ||
    records.conditions.length > 0 ||
    matched !== result.totalRows;
  const number = (i: number) => result.rowNumbers?.[i] ?? page * 100 + i + 1;
  return (
    <>
      <div className="result-summary">
        <input
          className="records-search"
          aria-label="Search retained rows"
          placeholder="Search retained rows…"
          maxLength={1000}
          value={records.search}
          onChange={(e) => apply({ search: e.target.value }, 250)}
        />
        {filtered
          ? `${matched.toLocaleString()} of ${result.totalRows.toLocaleString()} rows retained`
          : `${result.totalRows.toLocaleString()} rows retained`}
        {result.truncated ? " · result limit reached" : ""}
        {!settled && <small role="status">Updating…</small>}
        {filtered && (
          <button onClick={() => apply({ search: "", conditions: [] })}>
            Clear filters
          </button>
        )}
        <small>Select a row number for full details</small>
        <span>{result.elapsedMs} ms</span>
      </div>
      {filterError && (
        <p className="muted padded" role="alert">
          {filterError}
        </p>
      )}
      <div className="table-scroll" aria-busy={!settled}>
        <table>
          <thead>
            <tr>
              <th className="row-index" scope="col">
                Row
              </th>
              {result.fields.map((f) => {
                const condition = records.conditions.find(
                  (c) => c.field === f.name,
                );
                return (
                  <th key={f.name} scope="col">
                    <SortHeader
                      label={f.name}
                      field={f.name}
                      sort={records.sort}
                      onSort={(sort) => apply({ sort })}
                    />
                    <small>{f.dataType}</small>
                    <ColumnFilterInput
                      label={f.name}
                      value={condition ? formatColumnFilter(condition) : ""}
                      onApply={(text) => {
                        const filter = parseColumnFilter(text);
                        apply({
                          conditions: [
                            ...intended.current.conditions.filter(
                              (c) => c.field !== f.name,
                            ),
                            ...(filter ? [{ field: f.name, ...filter }] : []),
                          ],
                        });
                      }}
                    />
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row, i) => (
              <tr
                key={number(i)}
                className={
                  selectedRow === number(i) ? "selected-row" : undefined
                }
              >
                <td className="row-index">
                  <button
                    aria-label={`Inspect row ${number(i)}`}
                    onClick={() => onInspectRow(row, number(i), result.fields)}
                  >
                    {number(i)}
                  </button>
                </td>
                {result.fields.map((f) => {
                  const value = row[f.name] ?? null,
                    summary =
                      f.dataType === "Path" ? pathSummary(value, source) : null;
                  return (
                    <td key={f.name}>
                      {summary !== null ? (
                        <span className="path-summary">{summary}</span>
                      ) : (
                        <ValueView value={value} compact />
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {!result.rows.length && filtered && (
          <p className="muted padded">No retained rows match.</p>
        )}
      </div>
      <div className="pagination">
        <span>
          Rows {matched ? page * 100 + 1 : 0}–
          {Math.min((page + 1) * 100, matched)} of {matched}
        </span>
        <button
          disabled={!settled || page === 0}
          onClick={() => turnPage(page - 1)}
        >
          Previous
        </button>
        <button
          disabled={!settled || (page + 1) * 100 >= matched}
          onClick={() => turnPage(page + 1)}
        >
          Next
        </button>
      </div>
    </>
  );
}
