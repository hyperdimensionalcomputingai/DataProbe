// Self-contained Find points popover for the Embeddings view.
// Keeps typing, suggestions, and draft condition state local so keystrokes
// never trigger redraws of the 25k-point plot.
import { useEffect, useRef, useState } from "react";
import { ErrorText, shownError, type ShownError } from "./ErrorText";
import type { PropertyRule } from "./exploration";

export type FindPoint = {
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

export type FindMatch = FindPoint & {
  loaded: boolean;
  drawn: boolean;
  values: unknown[];
};

export type FindResult = {
  total: number;
  shown: number;
  drawnMatches: number;
  drawnBits: string;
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

export const pointNodeId = (p: Pick<FindPoint, "i" | "row">): number =>
  p.i !== null && p.i !== undefined ? p.i : -(p.row + 1);

const number = (n: number) => n.toLocaleString();
const formatCell = (v: unknown): string =>
  v === null || v === undefined ? "(null)" : String(v);

export function EmbeddingFind({
  spaceKey,
  target,
  colourable,
  textColumns,
  defaultSearchColumn,
  activeFind,
  selectedId,
  rpc,
  onResults,
  onPickPoint,
  focusRequest,
  onFocusRequestHandled,
}: {
  /** Changes whenever the open table/column space is replaced. */
  spaceKey: string;
  target: { table: string; column: string };
  colourable: string[];
  textColumns: string[];
  defaultSearchColumn: string;
  activeFind?: FindResult;
  selectedId?: number;
  rpc: <T>(op: string, body?: Record<string, unknown>) => Promise<T>;
  /** Called only when committed search results change or are cleared. */
  onResults: (result: FindResult | undefined, autoSelectId?: number) => void;
  /** Shared selection + pendingFocus handler for suggestions and result clicks. */
  onPickPoint: (id: number) => void;
  focusRequest?: EmbeddingFocusRequest;
  onFocusRequestHandled?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [searchColumn, setSearchColumn] = useState(defaultSearchColumn);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [moreSuggestions, setMoreSuggestions] = useState(false);
  const [conditions, setConditions] = useState<PropertyRule[]>([]);
  const [draftField, setDraftField] = useState(colourable[0] ?? "");
  const [draftOp, setDraftOp] = useState<PropertyRule["operator"]>("equals");
  const [draftValue, setDraftValue] = useState("");
  const [finding, setFinding] = useState<string>();
  const [findError, setFindError] = useState<ShownError>();

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const findIdRef = useRef<string | undefined>(undefined);
  const suggestSeqRef = useRef(0);
  const handledNonceRef = useRef<number | undefined>(undefined);
  const spaceKeyRef = useRef(spaceKey);
  spaceKeyRef.current = spaceKey;

  // Reset search state and cancel in-flight requests when the open space changes.
  useEffect(() => {
    setSearchColumn(defaultSearchColumn);
    setDraftField((prev) =>
      prev && colourable.includes(prev) ? prev : (colourable[0] ?? ""),
    );
    setSuggestions([]);
    setMoreSuggestions(false);
    setFindError(undefined);
    suggestSeqRef.current += 1;
    if (findIdRef.current) {
      void rpc("cancel", { requestId: findIdRef.current }).catch(() => {});
      findIdRef.current = undefined;
    }
    setFinding(undefined);
    return () => {
      suggestSeqRef.current += 1;
      if (findIdRef.current) {
        void rpc("cancel", { requestId: findIdRef.current }).catch(() => {});
        findIdRef.current = undefined;
      }
    };
  }, [spaceKey]);

  // Focus the quick-search box whenever the popover opens.
  useEffect(() => {
    if (open && textColumns.length > 0) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open, textColumns.length]);

  // Dismiss popover on outside pointer press while retaining active highlights.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () =>
      document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  // Debounced quick-search suggestions over loaded rows only (no whole-table scan).
  useEffect(() => {
    if (!searchColumn || !searchText.trim()) {
      suggestSeqRef.current += 1;
      setSuggestions([]);
      setMoreSuggestions(false);
      return;
    }
    const seq = ++suggestSeqRef.current;
    const key = spaceKey;
    const timer = window.setTimeout(() => {
      rpc<{ column: string; suggestions: Suggestion[]; more: boolean }>(
        "embedding-suggest",
        { ...target, field: searchColumn, text: searchText },
      ).then(
        (res) => {
          if (suggestSeqRef.current !== seq || spaceKeyRef.current !== key)
            return;
          setSuggestions(res.suggestions);
          setMoreSuggestions(res.more);
        },
        () => {},
      );
    }, 150);
    return () => {
      window.clearTimeout(timer);
    };
  }, [spaceKey, searchColumn, searchText]);

  const cancelFind = () => {
    if (findIdRef.current) {
      void rpc("cancel", { requestId: findIdRef.current }).catch(() => {});
      findIdRef.current = undefined;
    }
    setFinding(undefined);
  };

  const clearFind = () => {
    cancelFind();
    suggestSeqRef.current += 1;
    setSuggestions([]);
    setMoreSuggestions(false);
    setFindError(undefined);
    setConditions([]);
    setSearchText("");
    onResults(undefined);
  };

  const runFind = (rules: PropertyRule[]) => {
    if (rules.length === 0) {
      clearFind();
      return;
    }
    cancelFind();
    suggestSeqRef.current += 1;
    setSuggestions([]);
    setMoreSuggestions(false);
    const key = spaceKey;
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
          if (findIdRef.current !== requestId || spaceKeyRef.current !== key)
            return;
          const autoSelectId =
            res.matches.length === 1 ? pointNodeId(res.matches[0]) : undefined;
          onResults(res, autoSelectId);
        },
        (e) => {
          if (findIdRef.current !== requestId || spaceKeyRef.current !== key)
            return;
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

  // Run a "Show in embeddings" focus request exactly once when its target space is open.
  useEffect(() => {
    if (!focusRequest || handledNonceRef.current === focusRequest.nonce) return;
    if (target.table !== focusRequest.table) return;
    if (focusRequest.column && target.column !== focusRequest.column) return;
    handledNonceRef.current = focusRequest.nonce;
    setOpen(true);
    setShowFilters(true);
    setConditions([focusRequest.condition]);
    runFind([focusRequest.condition]);
    onFocusRequestHandled?.();
  }, [focusRequest, target.table, target.column]);

  const summaryLabel = activeFind
    ? `Find points · ${number(activeFind.total)} ${activeFind.total === 1 ? "match" : "matches"}`
    : "Find points";

  return (
    <div ref={rootRef} className="embedding-find">
      <button
        type="button"
        className="embedding-find-trigger"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {summaryLabel}
      </button>
      {open && (
        <div
          className="embedding-find-panel"
          role="dialog"
          aria-label="Find points"
        >
          <div className="embedding-find-head">
            <strong>Find points</strong>
            <button
              type="button"
              className="link small"
              onClick={() => setOpen(false)}
              aria-label="Close Find points"
            >
              Done
            </button>
          </div>
          {textColumns.length > 0 && (
            <div className="embedding-find-quick">
              <div className="embedding-find-quick-row">
                <input
                  ref={inputRef}
                  type="search"
                  aria-label="Quick search"
                  placeholder={`Search ${searchColumn}…`}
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
                <label className="small muted">
                  in
                  <select
                    aria-label="Search in column"
                    value={searchColumn}
                    onChange={(e) => {
                      suggestSeqRef.current += 1;
                      setSuggestions([]);
                      setMoreSuggestions(false);
                      setSearchColumn(e.target.value);
                    }}
                  >
                    {textColumns.map((col) => (
                      <option key={col} value={col}>
                        {col}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {suggestions.length > 0 && (
                <div className="embedding-find-section">
                  <p className="small muted">
                    Loaded rows (press Enter for whole table)
                  </p>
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
                            onPickPoint(s.i);
                            setSuggestions([]);
                            setMoreSuggestions(false);
                          }}
                        >
                          {s.name}
                          {s.value !== s.name && (
                            <span className="muted"> · {s.value}</span>
                          )}
                        </button>
                      </li>
                    ))}
                    {moreSuggestions && (
                      <li className="small muted">
                        More loaded matches available · press Enter to search
                        the whole table
                      </li>
                    )}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="embedding-find-actions">
            <button
              type="button"
              className="small"
              aria-expanded={showFilters}
              onClick={() => setShowFilters((v) => !v)}
            >
              {showFilters ? "Hide filter" : "Add filter"}
            </button>
            {finding && (
              <button type="button" className="small" onClick={cancelFind}>
                Cancel
              </button>
            )}
            {(activeFind || conditions.length > 0 || searchText) && (
              <button type="button" className="small" onClick={clearFind}>
                Clear
              </button>
            )}
          </div>

          {showFilters && (
            <div className="embedding-find-filters">
              <div className="embedding-find-conditions">
                <select
                  aria-label="Condition column"
                  value={draftField}
                  onChange={(e) => setDraftField(e.target.value)}
                >
                  {colourable.map((c) => (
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
              <button
                type="button"
                disabled={conditions.length === 0 || !!finding}
                onClick={() => runFind(conditions)}
              >
                Search whole table
              </button>
            </div>
          )}

          {findError && (
            <div role="alert">
              <ErrorText message={findError} />
            </div>
          )}

          {activeFind && (
            <div className="embedding-find-results">
              <p className="small muted" role="status">
                Whole table: {number(activeFind.total)}{" "}
                {activeFind.total === 1 ? "match" : "matches"}
                {activeFind.drawnMatches > 0 &&
                  ` · ${number(activeFind.drawnMatches)} highlighted on plot`}
                {activeFind.total > activeFind.shown &&
                  ` · listing first ${number(activeFind.shown)}`}
                {activeFind.unloadedCapped &&
                  " · some unloaded matches omitted"}
                {activeFind.unindexed.length > 0 &&
                  ` · no applicable index on ${activeFind.unindexed.join(", ")}`}
              </p>
              {activeFind.matches.length > 0 && (
                <ul className="embedding-match-list">
                  {activeFind.matches.map((m) => {
                    const id = pointNodeId(m);
                    // Avoid repeating the display name when the only condition value matches it.
                    const extras = m.values
                      .map(formatCell)
                      .filter(
                        (val, idx) =>
                          !(
                            val === m.name &&
                            conditions.length === 1 &&
                            idx === 0
                          ),
                      );
                    return (
                      <li key={m.row}>
                        <button
                          type="button"
                          className="link"
                          aria-current={selectedId === id ? "true" : undefined}
                          onClick={() => onPickPoint(id)}
                        >
                          {m.name}
                        </button>
                        {(extras.length > 0 || !m.loaded) && (
                          <span className="small muted">
                            {extras.join(" · ")}
                            {!m.loaded &&
                              (extras.length > 0 ? " · " : "") +
                                "loaded on demand"}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
