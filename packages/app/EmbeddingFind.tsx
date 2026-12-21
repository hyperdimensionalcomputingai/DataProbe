// Persistent toolbar search box and contextual popover for the Embeddings view.
// Keeps typing, suggestions, and draft filter state local so keystrokes never
// trigger redraws of the 25k-point plot.
import { useEffect, useRef, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faMagnifyingGlass, faXmark } from "@fortawesome/free-solid-svg-icons";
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
  clearNonce = 0,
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
  /** Incremented by parent when Escape clears highlights so local state resets together. */
  clearNonce?: number;
  rpc: <T>(op: string, body?: Record<string, unknown>) => Promise<T>;
  /** Called only when committed search results change or are cleared. */
  onResults: (result: FindResult | undefined, autoSelectId?: number) => void;
  /** Shared selection + focus handler for suggestions and result clicks. */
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
  const [suggestionsSettled, setSuggestionsSettled] = useState(false);
  const [activeSuggestion, setActiveSuggestion] = useState(-1);
  // Advanced filter rules kept separate from quick search so both compose predictably.
  const [conditions, setConditions] = useState<PropertyRule[]>([]);
  const [draftField, setDraftField] = useState(colourable[0] ?? "");
  const [draftOp, setDraftOp] = useState<PropertyRule["operator"]>("equals");
  const [draftValue, setDraftValue] = useState("");
  const [finding, setFinding] = useState<string>();
  const [findError, setFindError] = useState<ShownError>();
  const [committedText, setCommittedText] = useState("");
  const [committedColumn, setCommittedColumn] = useState("");

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const findIdRef = useRef<string | undefined>(undefined);
  const suggestSeqRef = useRef(0);
  const handledNonceRef = useRef<number | undefined>(undefined);
  const prevClearNonceRef = useRef(clearNonce);
  const spaceKeyRef = useRef(spaceKey);
  spaceKeyRef.current = spaceKey;

  const cancelFind = () => {
    if (findIdRef.current) {
      void rpc("cancel", { requestId: findIdRef.current }).catch(() => {});
      findIdRef.current = undefined;
    }
    setFinding(undefined);
  };

  const resetAll = (notifyParent: boolean) => {
    cancelFind();
    suggestSeqRef.current += 1;
    setSuggestions([]);
    setMoreSuggestions(false);
    setSuggestionsSettled(false);
    setActiveSuggestion(-1);
    setFindError(undefined);
    setConditions([]);
    setSearchText("");
    setCommittedText("");
    setCommittedColumn("");
    if (notifyParent) onResults(undefined);
  };

  // Reset search state and cancel in-flight requests when the open space changes.
  useEffect(() => {
    setSearchColumn(defaultSearchColumn);
    setDraftField((prev) =>
      prev && colourable.includes(prev) ? prev : (colourable[0] ?? ""),
    );
    resetAll(false);
    return () => {
      suggestSeqRef.current += 1;
      if (findIdRef.current) {
        void rpc("cancel", { requestId: findIdRef.current }).catch(() => {});
        findIdRef.current = undefined;
      }
    };
  }, [spaceKey]);

  // Reset local search state whenever parent triggers Escape clear.
  useEffect(() => {
    if (clearNonce === prevClearNonceRef.current) return;
    prevClearNonceRef.current = clearNonce;
    resetAll(false);
  }, [clearNonce]);

  // Dismiss popover on outside pointer press while retaining search text, selection, and highlights.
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
    const trimmed = searchText.trim();
    if (!searchColumn || !trimmed) {
      suggestSeqRef.current += 1;
      setSuggestions([]);
      setMoreSuggestions(false);
      setSuggestionsSettled(false);
      setActiveSuggestion(-1);
      return;
    }
    setSuggestionsSettled(false);
    setActiveSuggestion(-1);
    const seq = ++suggestSeqRef.current;
    const key = spaceKey;
    const timer = window.setTimeout(() => {
      rpc<{ column: string; suggestions: Suggestion[]; more: boolean }>(
        "embedding-suggest",
        { ...target, field: searchColumn, text: trimmed },
      ).then(
        (res) => {
          if (suggestSeqRef.current !== seq || spaceKeyRef.current !== key)
            return;
          setSuggestions(res.suggestions);
          setMoreSuggestions(res.more);
          setSuggestionsSettled(true);
        },
        () => {},
      );
    }, 150);
    return () => {
      window.clearTimeout(timer);
    };
  }, [spaceKey, searchColumn, searchText]);

  const invalidateStaleResults = () => {
    cancelFind();
    setFindError(undefined);
    if (activeFind) onResults(undefined);
  };

  const runFind = (
    quickText: string,
    quickColumn: string,
    extraConditions: PropertyRule[],
  ) => {
    const rules: PropertyRule[] = [];
    const trimmed = quickText.trim();
    if (trimmed && quickColumn) {
      rules.push({
        field: quickColumn,
        operator: "contains",
        value: trimmed,
      });
    }
    rules.push(...extraConditions);
    if (rules.length === 0) {
      resetAll(true);
      return;
    }
    cancelFind();
    suggestSeqRef.current += 1;
    setSuggestions([]);
    setMoreSuggestions(false);
    setSuggestionsSettled(false);
    setActiveSuggestion(-1);
    setCommittedText(trimmed);
    setCommittedColumn(trimmed ? quickColumn : "");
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
    setSearchText("");
    setConditions([focusRequest.condition]);
    runFind("", searchColumn, [focusRequest.condition]);
    onFocusRequestHandled?.();
  }, [focusRequest, target.table, target.column]);

  const hasTextColumns = textColumns.length > 0;
  const hasDraft =
    searchText.trim().length > 0 || conditions.length > 0 || !!activeFind;
  const isStaleQuick =
    !!activeFind &&
    (searchText.trim() !== committedText ||
      (committedText !== "" && searchColumn !== committedColumn));
  const shownFind = isStaleQuick ? undefined : activeFind;
  const trimmedQuery = searchText.trim();
  const hasQuickHint = hasTextColumns && trimmedQuery.length > 0 && !shownFind;

  const pickSuggestion = (s: Suggestion) => {
    onPickPoint(s.i);
    setSuggestions([]);
    setMoreSuggestions(false);
    setSuggestionsSettled(false);
    setActiveSuggestion(-1);
    setOpen(false);
  };

  const countLabel = shownFind
    ? `${number(shownFind.total)} ${shownFind.total === 1 ? "match" : "matches"}`
    : undefined;

  return (
    <div ref={rootRef} className="embedding-find">
      {hasTextColumns ? (
        <div className="embedding-search-wrap">
          <div className="embedding-search-box">
            <FontAwesomeIcon
              icon={faMagnifyingGlass}
              className="embedding-search-icon"
              aria-hidden="true"
            />
            <input
              ref={inputRef}
              type="search"
              className="embedding-search-input"
              aria-label="Search"
              placeholder="Search"
              value={searchText}
              onFocus={() => setOpen(true)}
              onClick={() => setOpen(true)}
              onChange={(e) => {
                const next = e.target.value;
                setSearchText(next);
                setOpen(true);
                if (activeFind && next.trim() !== committedText) {
                  invalidateStaleResults();
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" && suggestions.length > 0) {
                  e.preventDefault();
                  setOpen(true);
                  setActiveSuggestion((prev) =>
                    prev < suggestions.length - 1 ? prev + 1 : 0,
                  );
                } else if (e.key === "ArrowUp" && suggestions.length > 0) {
                  e.preventDefault();
                  setActiveSuggestion((prev) =>
                    prev > 0 ? prev - 1 : suggestions.length - 1,
                  );
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  if (
                    activeSuggestion >= 0 &&
                    activeSuggestion < suggestions.length
                  ) {
                    pickSuggestion(suggestions[activeSuggestion]);
                  } else if (trimmedQuery || conditions.length > 0) {
                    setOpen(true);
                    runFind(searchText, searchColumn, conditions);
                  }
                }
              }}
            />
            {hasDraft && (
              <button
                type="button"
                className="embedding-search-clear"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => {
                  resetAll(true);
                  inputRef.current?.focus();
                }}
              >
                <FontAwesomeIcon icon={faXmark} />
              </button>
            )}
          </div>
          {countLabel && (
            <span className="small muted embedding-search-count" role="status">
              {countLabel}
            </span>
          )}
        </div>
      ) : (
        <button
          type="button"
          className="embedding-find-trigger"
          aria-expanded={open}
          onClick={() => {
            setOpen((v) => !v);
            setShowFilters(true);
          }}
        >
          Filters{countLabel ? ` · ${countLabel}` : ""}
        </button>
      )}

      {open && (
        <div
          className="embedding-find-panel"
          role="dialog"
          aria-label="Search options"
        >
          {hasTextColumns && (
            <div className="embedding-find-quick-row">
              <label className="small muted">
                Search in
                <select
                  aria-label="Search in column"
                  value={searchColumn}
                  onChange={(e) => {
                    const next = e.target.value;
                    suggestSeqRef.current += 1;
                    setSuggestions([]);
                    setMoreSuggestions(false);
                    setSuggestionsSettled(false);
                    setActiveSuggestion(-1);
                    setSearchColumn(next);
                    if (activeFind && next !== committedColumn) {
                      invalidateStaleResults();
                    }
                  }}
                >
                  {textColumns.map((col) => (
                    <option key={col} value={col}>
                      {col}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="link small"
                onClick={() => setOpen(false)}
                aria-label="Close search panel"
              >
                Done
              </button>
            </div>
          )}

          {hasQuickHint && (
            <div className="embedding-find-section">
              <p className="small muted embedding-find-hint">
                Press Enter to search all rows
              </p>
              {suggestions.length > 0 ? (
                <ul
                  className="embedding-suggestions"
                  aria-label="Loaded row suggestions"
                >
                  {suggestions.map((s, idx) => (
                    <li key={s.i}>
                      <button
                        type="button"
                        className={
                          idx === activeSuggestion
                            ? "link embedding-suggestion-active"
                            : "link"
                        }
                        aria-selected={idx === activeSuggestion}
                        onClick={() => pickSuggestion(s)}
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
                      More loaded matches available
                    </li>
                  )}
                </ul>
              ) : (
                suggestionsSettled && (
                  <p className="small muted">No matches among loaded rows.</p>
                )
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
            {!hasTextColumns && (
              <button
                type="button"
                className="link small"
                onClick={() => setOpen(false)}
                aria-label="Close filters"
              >
                Done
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
                      runFind(searchText, searchColumn, next);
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
                disabled={
                  (conditions.length === 0 && !trimmedQuery) || !!finding
                }
                onClick={() => runFind(searchText, searchColumn, conditions)}
              >
                Search all rows
              </button>
            </div>
          )}

          {findError && (
            <div role="alert">
              <ErrorText message={findError} />
            </div>
          )}

          {shownFind && (
            <div className="embedding-find-results">
              <p className="small muted" role="status">
                Whole table:{" "}
                {shownFind.total === 0
                  ? "no matches"
                  : `${number(shownFind.total)} ${shownFind.total === 1 ? "match" : "matches"}`}
                {shownFind.drawnMatches > 0 &&
                  ` · ${number(shownFind.drawnMatches)} highlighted on plot`}
                {shownFind.total > shownFind.shown &&
                  ` · listing first ${number(shownFind.shown)}`}
                {shownFind.unloadedCapped && " · some unloaded matches omitted"}
                {shownFind.unindexed.length > 0 &&
                  ` · no index on ${shownFind.unindexed.join(", ")}`}
              </p>
              {shownFind.matches.length > 0 && (
                <ul className="embedding-match-list">
                  {shownFind.matches.map((m) => {
                    const id = pointNodeId(m);
                    // Avoid repeating the display name when the only condition value matches it.
                    const extras = m.values
                      .map(formatCell)
                      .filter(
                        (val, idx) =>
                          !(
                            val === m.name &&
                            m.values.length === 1 &&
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
