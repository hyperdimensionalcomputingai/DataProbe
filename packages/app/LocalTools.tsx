import { checkedParameters, formFields } from "./saved-query-forms";
import { useEffect, useRef, useState } from "react";
import type {
  Graph,
  Provider,
  QueryLanguage,
  QueryParameters,
  QueryResult,
  Source,
} from "./types";
import {
  csvRows,
  downloadLocal,
  formatQuery,
  graphSvg,
  readLocalWork,
  sheetHtml,
  sourceScope,
  type LocalWork,
  type StoredView,
} from "./local-work";
import { ErrorText } from "./ErrorText";

export function compareDocuments(a: any, b: any, path = ""): any[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a && b && typeof a === "object" && typeof b === "object") {
    if (
      Array.isArray(a) &&
      Array.isArray(b) &&
      [...a, ...b].every(
        (x) => x && typeof (x.name ?? x.label ?? x.id) === "string",
      )
    ) {
      const key = (x: any) => x.name ?? x.label ?? x.id;
      const keys = [...new Set([...a, ...b].map(key))];
      return keys
        .flatMap((k) =>
          compareDocuments(
            a.find((x) => key(x) === k),
            b.find((x) => key(x) === k),
            path + "/" + k,
          ),
        )
        .slice(0, 256);
    }
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return keys
      .flatMap((k) => compareDocuments(a[k], b[k], path + "/" + k))
      .slice(0, 256);
  }
  return [
    {
      path,
      before: a === undefined ? "Missing" : JSON.stringify(a),
      after: b === undefined ? "Missing" : JSON.stringify(b),
    },
  ];
}

/** Local tools persist definitions in the existing project and execute only explicit read requests. */
export function LocalTools({
  mode,
  source,
  provider,
  work,
  onWork,
  language,
  query,
  parameters,
  graph,
  onQuery,
  onView,
  viewSnapshot,
}: {
  mode: string;
  source: Source;
  provider: Provider;
  work: LocalWork;
  onWork: (work: LocalWork) => void;
  language: QueryLanguage;
  query: string;
  parameters: QueryParameters;
  graph: Graph;
  onQuery: (q: string, p: QueryParameters, l?: QueryLanguage) => void;
  onView: (v: StoredView) => void;
  viewSnapshot: () => Omit<StoredView, "id" | "name">;
}) {
  const [result, setResult] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [historyTerm, setHistoryTerm] = useState(""),
    [name, setName] = useState(""),
    [selected, setSelected] = useState(""),
    [panelKind, setPanelKind] = useState<
      "graph" | "table" | "metric" | "chart" | "text"
    >("table"),
    [queryId, setQueryId] = useState(""),
    [panelTitle, setPanelTitle] = useState(""),
    [panelText, setPanelText] = useState(""),
    [sheetResults, setSheetResults] = useState<Record<string, QueryResult>>({});
  const active = useRef<string | null>(null),
    live = useRef(true),
    previewFrame = useRef<HTMLIFrameElement>(null),
    readinessSeq = useRef(0);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      if (active.current)
        void provider.rpc({
          op: "cancel",
          sessionId: source.sessionId,
          requestId: active.current,
        });
    };
  }, [source.sessionId]);
  async function inspect() {
    const seq = ++readinessSeq.current;
    setBusy(true);
    setError("");
    try {
      const next = await provider.rpc({
        op: "source-readiness",
        sessionId: source.sessionId,
      });
      if (live.current && readinessSeq.current === seq) setResult(next);
    } catch (e) {
      if (live.current && readinessSeq.current === seq) setError(String(e));
    } finally {
      if (live.current && readinessSeq.current === seq) setBusy(false);
    }
  }
  useEffect(() => {
    if (mode === "readiness") void inspect();
    else readinessSeq.current++;
  }, [mode, source.sessionId]);
  function update(next: LocalWork) {
    if (busy) return;
    setSheetResults({});
    try {
      onWork(readLocalWork(next));
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }
  const sheet = work.sheets.find((s) => s.id === selected),
    savedQueries = (source.workspace.savedQueries || []).filter(
      (q) => !q.nodeType,
    );
  const html = sheet ? sheetHtml(sheet, sheetResults, source) : "";
  async function exportText(filename: string, contents: string, mime: string) {
    try {
      if (provider.saveDocument)
        await provider.saveDocument(filename, contents);
      else downloadLocal(filename, contents, mime);
    } catch (e) {
      setError(String(e));
    }
  }
  return (
    <div className="local-tools">
      {error && (
        <p role="alert">
          <ErrorText message={error} />
        </p>
      )}
      {!source.project && (
        <p className="notice">
          Create a named project to retain definitions after this window closes.
        </p>
      )}
      {mode === "readiness" && (
        <>
          <button disabled={busy} onClick={inspect}>
            {busy ? "Checking exact table versions…" : "Check data access"}
          </button>
          {busy && !result && (
            <p className="muted" role="status">
              Checking table versions…
            </p>
          )}
          {result && (
            <>
              <ul>
                {result.steps.map((s: any) => (
                  <li key={s.name}>
                    {s.name}: <strong>{s.status}</strong>
                  </li>
                ))}
              </ul>
              {result.error && (
                <p role="alert">
                  <ErrorText message={result.error} />
                </p>
              )}
              <p>{result.mappingOrigin}</p>
              <p>{result.scope}</p>
              {result.diagnostic && <p>{result.diagnostic}</p>}
              <table>
                <thead>
                  <tr>
                    <th>Table</th>
                    <th>Pinned version</th>
                    <th>Rows</th>
                  </tr>
                </thead>
                <tbody>
                  {result.tables?.map((t: any) => (
                    <tr key={t.name}>
                      <td>{t.name}</td>
                      <td>{t.version}</td>
                      <td>{t.rows}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
      {mode === "queries" && (
        <>
          <div className="tool-actions">
            <button
              onClick={() => {
                const id = crypto.randomUUID();
                update({
                  ...work,
                  tabs: [
                    ...work.tabs,
                    {
                      id,
                      name: `Query ${work.tabs.length + 1}`,
                      language,
                      query,
                      parameters: structuredClone(parameters),
                    },
                  ],
                  activeTab: id,
                });
              }}
            >
              Keep current query as a tab
            </button>
            <button
              onClick={() =>
                onQuery(formatQuery(query, language), parameters, language)
              }
            >
              Format current query
            </button>
          </div>
          <h3>Query tabs</h3>
          {work.tabs.length === 0 && (
            <p className="muted">No saved query tabs yet.</p>
          )}
          {work.tabs.map((t) => (
            <div className="local-definition" key={t.id}>
              <input
                aria-label="Query tab name"
                maxLength={120}
                value={t.name}
                onChange={(e) =>
                  update({
                    ...work,
                    tabs: work.tabs.map((x) =>
                      x.id === t.id ? { ...x, name: e.target.value } : x,
                    ),
                  })
                }
              />
              <button
                onClick={() => {
                  onQuery(t.query, t.parameters, t.language);
                  update({ ...work, activeTab: t.id });
                }}
              >
                Load tab
              </button>
              <button
                onClick={() =>
                  update({
                    ...work,
                    tabs: work.tabs.map((x) =>
                      x.id === t.id
                        ? {
                            ...x,
                            language,
                            query,
                            parameters: structuredClone(parameters),
                          }
                        : x,
                    ),
                  })
                }
              >
                Replace with editor
              </button>
              <button
                onClick={() =>
                  update({
                    ...work,
                    tabs: work.tabs.filter((x) => x.id !== t.id),
                  })
                }
              >
                Close tab
              </button>
            </div>
          ))}
          <h3>Recent executions</h3>
          <input
            autoFocus
            aria-label="Search query history"
            placeholder="Search query history"
            value={historyTerm}
            onChange={(e) => setHistoryTerm(e.target.value)}
          />
          <button onClick={() => update({ ...work, history: [] })}>
            Clear local execution history
          </button>
          <p>
            History retains definitions and diagnostics, not result rows.
            Loading does not execute a query.
          </p>
          {(() => {
            const matches = work.history.filter((h) =>
              h.query
                .toLocaleLowerCase()
                .includes(historyTerm.toLocaleLowerCase()),
            );
            if (matches.length === 0)
              return (
                <p className="muted">
                  {work.history.length
                    ? "No matching execution records."
                    : "No recent executions yet."}
                </p>
              );
            return matches.map((h) => (
              <details key={h.id}>
                <summary>
                  {h.time} · {h.status} · {h.elapsedMs ?? "—"} ms ·{" "}
                  {h.totalRows ?? "—"} retained rows
                </summary>
                <p>{h.scope}</p>
                <p>
                  Publication: {h.publicationId || "Standalone pinned tables"}
                </p>
                <pre>{h.query}</pre>
                {h.error && (
                  <p role="alert">
                    <ErrorText message={h.error} />
                  </p>
                )}
                <button
                  onClick={() => onQuery(h.query, h.parameters, h.language)}
                >
                  Load execution definition
                </button>
              </details>
            ));
          })()}
          <p>
            Execution plan/operator metrics are unavailable in the current query
            engine interface; elapsed time and retained counts are measured.
          </p>
        </>
      )}
      {mode === "views" && (
        <>
          <label>
            View name
            <input
              value={name}
              maxLength={120}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <button
            disabled={busy || !name.trim()}
            onClick={() => {
              update({
                ...work,
                views: [
                  ...work.views,
                  {
                    ...viewSnapshot(),
                    id: crypto.randomUUID(),
                    name: name.trim(),
                  },
                ],
              });
              setName("");
            }}
          >
            Keep this exploration state
          </button>
          <p>
            Views retain identities, filters, appearance/layout references and
            pinned publication identity. Query execution remains explicit.
          </p>
          {work.views.length === 0 && (
            <p className="muted">No saved views yet.</p>
          )}
          {work.views.map((v) => (
            <div className="local-definition" key={v.id}>
              <strong>{v.name}</strong>
              <span>{v.publicationId?.slice(0, 8) || "Standalone"}</span>
              <button
                onClick={() => {
                  if (
                    v.sourceId !== source.sourceId ||
                    v.publicationId !== null
                  ) {
                    setError(
                      "This view belongs to another source/publication. Open that pinned publication first; no table heads were substituted.",
                    );
                    return;
                  }
                  onView(v);
                }}
              >
                Restore exploration state
              </button>
              <button
                onClick={() =>
                  update({
                    ...work,
                    views: work.views.filter((x) => x.id !== v.id),
                  })
                }
              >
                Remove view
              </button>
            </div>
          ))}
          <button
            onClick={() =>
              exportText(
                "hdc-loaded-graph.svg",
                graphSvg(graph, source.workspace.appearance),
                "image/svg+xml",
              )
            }
          >
            Export loaded graph illustration
          </button>
          <p>
            SVG illustration contains at most 100 returned nodes and
            relationships whose endpoints are included.
          </p>
        </>
      )}
      {mode === "sheets" && (
        <>
          <p>
            Local output documents run saved read-only queries against this
            pinned source. They are not hosted or shared services.
          </p>
          <div className="tool-actions">
            <input
              aria-label="Output document name"
              value={name}
              maxLength={120}
              onChange={(e) => setName(e.target.value)}
            />
            <button
              disabled={busy || !name.trim()}
              onClick={() => {
                const id = crypto.randomUUID();
                update({
                  ...work,
                  sheets: [
                    ...work.sheets,
                    { id, name: name.trim(), panels: [], parameters: {} },
                  ],
                });
                setSelected(id);
                setSheetResults({});
              }}
            >
              Create local output document
            </button>
            <select
              aria-label="Choose output document"
              disabled={busy}
              value={selected}
              onChange={(e) => {
                setSelected(e.target.value);
                setSheetResults({});
              }}
            >
              <option value="">Choose document</option>
              {work.sheets.map((s) => (
                <option value={s.id} key={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          {sheet && (
            <>
              <h3>{sheet.name}</h3>
              <div className="tool-actions">
                <label>
                  Element type
                  <select
                    value={panelKind}
                    onChange={(e) => setPanelKind(e.target.value as any)}
                  >
                    <option value="table">Record table</option>
                    <option value="graph">Connection picture</option>
                    <option value="metric">Number</option>
                    <option value="chart">Category bars</option>
                    <option value="text">Written note</option>
                  </select>
                </label>
                <label>
                  Element title
                  <input
                    maxLength={120}
                    value={panelTitle}
                    onChange={(e) => setPanelTitle(e.target.value)}
                  />
                </label>
                {panelKind === "text" ? (
                  <textarea
                    aria-label="Document note"
                    value={panelText}
                    onChange={(e) => setPanelText(e.target.value)}
                  />
                ) : (
                  <select
                    aria-label="Saved query for element"
                    value={queryId}
                    onChange={(e) => setQueryId(e.target.value)}
                  >
                    <option value="">Choose saved query</option>
                    {savedQueries.map((q) => (
                      <option key={q.id} value={q.id}>
                        {q.name}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  disabled={
                    !panelTitle.trim() || (panelKind !== "text" && !queryId)
                  }
                  onClick={() => {
                    const selectedQuery =
                      panelKind !== "text"
                        ? savedQueries.find((q) => q.id === queryId)
                        : undefined;
                    update({
                      ...work,
                      sheets: work.sheets.map((s) =>
                        s.id === sheet.id
                          ? {
                              ...s,
                              panels: [
                                ...s.panels,
                                {
                                  id: crypto.randomUUID(),
                                  title: panelTitle.trim(),
                                  kind: panelKind,
                                  queryId:
                                    panelKind === "text" ? undefined : queryId,
                                  text:
                                    panelKind === "text"
                                      ? panelText
                                      : undefined,
                                },
                              ],
                              parameters: selectedQuery
                                ? {
                                    ...s.parameters,
                                    ...Object.fromEntries(
                                      Object.entries(
                                        formFields(selectedQuery),
                                      ).map(([key, spec]) => [
                                        key,
                                        selectedQuery.parameters[key] || {
                                          type: spec.type,
                                          value: "",
                                        },
                                      ]),
                                    ),
                                  }
                                : s.parameters,
                            }
                          : s,
                      ),
                    });
                  }}
                >
                  Add document element
                </button>
              </div>
              {Object.entries(sheet.parameters).map(([key, p]) => (
                <SheetParamInput
                  key={`${sheet.id}:${key}`}
                  name={key}
                  parameter={p}
                  onCommit={(value) => {
                    setSheetResults({});
                    update({
                      ...work,
                      sheets: work.sheets.map((s) =>
                        s.id === sheet.id
                          ? {
                              ...s,
                              parameters: {
                                ...s.parameters,
                                [key]: { ...p, value },
                              },
                            }
                          : s,
                      ),
                    });
                  }}
                />
              ))}
              {sheet.panels.length === 0 && (
                <p className="muted">No elements in this document yet.</p>
              )}
              {sheet.panels.map((p, i) => (
                <div className="local-definition" key={p.id}>
                  <strong>{p.title}</strong>
                  <span>{p.kind}</span>
                  <button
                    disabled={!i}
                    onClick={() => {
                      const panels = [...sheet.panels];
                      [panels[i - 1], panels[i]] = [panels[i], panels[i - 1]];
                      update({
                        ...work,
                        sheets: work.sheets.map((s) =>
                          s.id === sheet.id ? { ...s, panels } : s,
                        ),
                      });
                    }}
                  >
                    Move earlier
                  </button>
                  <button
                    onClick={() =>
                      update({
                        ...work,
                        sheets: work.sheets.map((s) =>
                          s.id === sheet.id
                            ? {
                                ...s,
                                panels: s.panels.filter((x) => x.id !== p.id),
                              }
                            : s,
                        ),
                      })
                    }
                  >
                    Remove element
                  </button>
                </div>
              ))}
              <div className="tool-actions">
                <button
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError("");
                    const next: Record<string, QueryResult> = {};
                    try {
                      for (const panel of sheet.panels) {
                        if (panel.kind === "text") continue;
                        if (!live.current) break;
                        const q = savedQueries.find(
                          (q) => q.id === panel.queryId,
                        );
                        if (!q)
                          throw new Error(
                            `Saved query missing for ${panel.title}`,
                          );
                        const id = crypto.randomUUID();
                        active.current = id;
                        const execution = {
                          query: q.query,
                          parameters: checkedParameters(q, {
                            ...q.parameters,
                            ...sheet.parameters,
                          }),
                          startedAt: new Date().toISOString(),
                          sourceId: source.sourceId,
                          publicationId: null,
                          scope: sourceScope(source),
                        };
                        const response = await provider.rpc<QueryResult>({
                          op: "query",
                          sessionId: source.sessionId,
                          purpose: "preview",
                          requestId: id,
                          query: execution.query,
                          parameters: execution.parameters,
                          savedQueryId: q.id,
                        });
                        next[panel.id] = { ...response, execution };
                      }
                      if (live.current) setSheetResults(next);
                    } catch (e) {
                      if (live.current) {
                        setSheetResults(next);
                        setError(String(e));
                      }
                    } finally {
                      active.current = null;
                      if (live.current) setBusy(false);
                    }
                  }}
                >
                  Run document queries
                </button>
                {busy && (
                  <button
                    onClick={() =>
                      active.current &&
                      provider.rpc({
                        op: "cancel",
                        sessionId: source.sessionId,
                        requestId: active.current,
                      })
                    }
                  >
                    Cancel document query
                  </button>
                )}
                <button
                  disabled={busy}
                  onClick={() =>
                    exportText(sheet.name + ".html", html, "text/html")
                  }
                >
                  Export portable HTML
                </button>
                <button
                  onClick={() => {
                    previewFrame.current?.contentWindow?.print();
                  }}
                >
                  Print / save PDF
                </button>
                <button
                  onClick={() =>
                    exportText(
                      sheet.name + ".json",
                      JSON.stringify(
                        {
                          format: "hdc-output-sheet",
                          version: 1,
                          definition: sheet,
                          results: sheetResults,
                          sourceId: source.sourceId,
                          publicationId: null,
                          scope: sourceScope(source),
                        },
                        null,
                        2,
                      ),
                      "application/json",
                    )
                  }
                >
                  Export recorded JSON
                </button>
                <button
                  onClick={() =>
                    update({
                      ...work,
                      sheets: work.sheets.filter((s) => s.id !== sheet.id),
                    })
                  }
                >
                  Remove local document
                </button>
              </div>
              {sheet.panels
                .filter((p) => sheetResults[p.id])
                .map((p) => (
                  <button
                    key={p.id}
                    onClick={() =>
                      exportText(
                        p.title + ".csv",
                        csvRows(sheetResults[p.id].rows),
                        "text/csv",
                      )
                    }
                  >
                    Export {p.title} rows
                  </button>
                ))}
              <p>
                Tables show at most 100 rows per query; graph illustrations show
                at most 100 nodes. Export scope is recorded. Counts produced by
                sampled queries remain sample counts.
              </p>
              <iframe
                ref={previewFrame}
                className="output-sheet-preview"
                title="Local output document preview"
                srcDoc={html}
              />
            </>
          )}
        </>
      )}
    </div>
  );
}

/** Buffers sheet parameter edits locally so results clear and validate only on commit. */
function SheetParamInput({
  name,
  parameter,
  onCommit,
}: {
  name: string;
  parameter: { type: string; value: string };
  onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState(parameter.value);
  useEffect(() => setDraft(parameter.value), [parameter.value]);
  const commit = () => {
    if (draft !== parameter.value) onCommit(draft);
  };
  return (
    <label>
      ${name} · {parameter.type}
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
    </label>
  );
}
