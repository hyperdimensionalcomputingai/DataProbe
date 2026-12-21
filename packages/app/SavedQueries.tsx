import { useState } from "react";
import { ParameterValueInput } from "./ParameterValueInput";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faCircleInfo,
  faFolderPlus,
  faPlay,
  faPlus,
  faPen,
  faTrash,
  faXmark,
} from "@fortawesome/free-solid-svg-icons";
import {
  validateFormDefinition,
  formFields,
  checkedParameters,
  needsNode,
} from "./saved-query-forms";
import type { QueryLanguage, QueryParameters, SavedQuery } from "./types";
import { ErrorText } from "./ErrorText";

interface Props {
  /** Opens the form with this draft: the editor's query or a node type's starter. */
  create?: Pick<
    SavedQuery,
    "query" | "parameters" | "nodeType" | "language"
  > | null;
  nodeTypes: string[];
  hasProject: boolean;
  queries: SavedQuery[];
  currentQuery: string;
  currentParameters: QueryParameters;
  currentLanguage?: QueryLanguage;
  onChange: (queries: SavedQuery[]) => void;
  onLoad: (query: SavedQuery) => void;
  onRun: (query: SavedQuery) => void;
  onCreateProject: () => void;
  onClose: () => void;
}

/** A project-owned query library with a small inline editor and explicit Run action. */
export function SavedQueries({
  create,
  nodeTypes,
  hasProject,
  queries,
  currentQuery,
  currentParameters,
  currentLanguage = "cypher",
  onChange,
  onLoad,
  onRun,
  onCreateProject,
  onClose,
}: Props) {
  const [editing, setEditing] = useState<SavedQuery | null>(() =>
    create
      ? {
          id: crypto.randomUUID(),
          name: "",
          ...create,
          parameters: { ...create.parameters },
        }
      : null,
  );
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState("");

  function save() {
    if (!editing) return;
    const name = editing.name.trim(),
      query = editing.query.trim();
    if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
      setError("Use a name of 1–80 characters without control characters.");
      return;
    }
    if (!query || new TextEncoder().encode(query).length > 16_384) {
      setError("Query must be 1–16 KiB of text.");
      return;
    }
    if (
      queries.some(
        (item) =>
          item.id !== editing.id &&
          item.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      setError("Choose a different name for this project.");
      return;
    }
    if (/\.\s*\$[A-Za-z_]/.test(query)) {
      setError(
        "Use a.name = $name for a value parameter. Property names cannot use dot-dollar syntax.",
      );
      return;
    }
    try {
      validateFormDefinition(editing);
    } catch (e) {
      setError(String(e));
      return;
    }
    const fields = formFields(editing);
    for (const spec of Object.values(fields)) {
      if (
        spec.minLength !== undefined &&
        spec.maxLength !== undefined &&
        spec.minLength > spec.maxLength
      ) {
        setError("Minimum length must not exceed maximum length");
        return;
      }
    }
    const parameters: QueryParameters = {};
    try {
      for (const [key, spec] of Object.entries(fields)) {
        if (!editing.parameters[key]) continue;
        const single = {
          ...editing,
          nodeType: null,
          query: `RETURN $${key}`,
          prompt: {
            title: editing.prompt?.title || name,
            fields: { [key]: spec },
          },
        };
        parameters[key] = checkedParameters(single, {
          [key]: editing.parameters[key],
        })[key];
      }
    } catch (e) {
      setError(String(e));
      return;
    }
    const next = {
      ...editing,
      parameters,
      name,
      query,
      prompt: { title: editing.prompt?.title || name, fields },
    };
    onChange(
      queries.some((item) => item.id === editing.id)
        ? queries.map((item) => (item.id === editing.id ? next : item))
        : [...queries, next],
    );
    setEditing(null);
    setError("");
  }

  return (
    <aside className="saved-queries" aria-label="Saved queries">
      <div className="saved-queries-header">
        <strong>Saved queries</strong>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close saved queries"
        >
          <FontAwesomeIcon icon={faXmark} />
        </button>
      </div>
      {!hasProject && (
        <div className="saved-queries-empty">
          <p>
            Create a project to add or edit queries alongside its source and
            appearance.
          </p>
          <button type="button" onClick={onCreateProject}>
            <FontAwesomeIcon icon={faFolderPlus} /> Create project
          </button>
        </div>
      )}
      {hasProject && (
        <>
          <button
            type="button"
            className="saved-query-create"
            disabled={!currentQuery.trim()}
            onClick={() => {
              setEditing({
                id: crypto.randomUUID(),
                name: "",
                language: currentLanguage,
                query: currentQuery,
                parameters: { ...currentParameters },
              });
              setDeleting(null);
              setError("");
            }}
          >
            <FontAwesomeIcon icon={faPlus} /> Save current query
          </button>
          {editing && (
            <div className="saved-query-form">
              <label>
                Name
                <input
                  autoFocus
                  maxLength={80}
                  value={editing.name}
                  onChange={(event) => {
                    setError("");
                    setEditing({ ...editing, name: event.target.value });
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") save();
                    if (event.key === "Escape") setEditing(null);
                  }}
                />
              </label>
              <label>
                Language
                <select
                  value={editing.language || "cypher"}
                  onChange={(e) => {
                    setError("");
                    setEditing({
                      ...editing,
                      language: e.target.value as QueryLanguage,
                    });
                  }}
                >
                  <option value="cypher">Cypher</option>
                  <option value="sql">SQL</option>
                </select>
              </label>
              <label>
                {editing.language === "sql" ? "SQL query" : "Cypher query"}
                <textarea
                  rows={5}
                  value={editing.query}
                  onChange={(event) => {
                    setError("");
                    setEditing({ ...editing, query: event.target.value });
                  }}
                />
              </label>
              <label>
                Query availability
                <select
                  value={editing.nodeType || ""}
                  onChange={(e) => {
                    setError("");
                    setEditing({ ...editing, nodeType: e.target.value || null });
                  }}
                >
                  <option value="">Global · stage menu</option>
                  {nodeTypes.map((label) => (
                    <option key={label}>{label}</option>
                  ))}
                </select>
              </label>
              <div className="parameter-title-field">
                <div className="parameter-help-heading">
                  <label htmlFor="saved-query-prompt-title">
                    Parameter dialog title
                  </label>
                  <details className="parameter-help" data-popup>
                    <summary
                      aria-label="Parameter instructions"
                      title="Parameter instructions"
                    >
                      <FontAwesomeIcon icon={faCircleInfo} />
                    </summary>
                    <div role="note" aria-label="Using query parameters">
                      <strong>Using query parameters</strong>
                      <p>
                        Write a value parameter such as{" "}
                        <code>a.name = $name</code>. Enter its value without
                        quotes in the run dialog.
                      </p>
                      <p>
                        Text searches accept <code>a.name CONTAINS $name</code>,{" "}
                        <code>STARTS WITH</code> and <code>ENDS WITH</code>.
                        Values are literal text, including percent signs and
                        underscores.
                      </p>
                      <p>
                        Use Integer for IDs, ranges, SKIP and LIMIT; Boolean for
                        true/false; and List / object (JSON) for{" "}
                        <code>a.id IN $ids</code> or <code>$filters.name</code>.
                        Enter dates as strings with <code>date($day)</code>.
                        Enable optional null values for filters such as{" "}
                        <code>$name IS NULL OR a.name = $name</code>.
                      </p>
                      <p>
                        The dialog title and field labels describe the prompt. A
                        default value is actual query input, not placeholder
                        text. String lengths and numeric bounds validate entries
                        before running.
                      </p>
                      <p>
                        Node-type queries can use <code>$nodeKey</code> to bind
                        the clicked node's exact key.
                      </p>
                    </div>
                  </details>
                </div>
                <input
                  id="saved-query-prompt-title"
                  value={editing.prompt?.title || editing.name}
                  onChange={(e) =>
                    setEditing({
                      ...editing,
                      prompt: {
                        title: e.target.value,
                        fields: formFields(editing),
                      },
                    })
                  }
                />
              </div>
              {Object.entries(formFields(editing)).map(([name, spec]) => {
                const update = (patch: Partial<typeof spec>) => {
                  const parameters = { ...editing.parameters };
                  if (patch.type && patch.type !== spec.type) {
                    delete parameters[name];
                    if (patch.type === "null")
                      parameters[name] = { type: "null", value: "" };
                  }
                  setEditing({
                    ...editing,
                    parameters,
                    prompt: {
                      title: editing.prompt?.title || editing.name,
                      fields: {
                        ...formFields(editing),
                        [name]: { ...spec, ...patch },
                      },
                    },
                  });
                };
                return (
                  <fieldset className="parameter-spec" key={name}>
                    <legend>${name}</legend>
                    <label>
                      Field label
                      <input
                        value={spec.title}
                        onChange={(e) => update({ title: e.target.value })}
                      />
                    </label>
                    <label>
                      Value type
                      <select
                        value={spec.type}
                        onChange={(e) => {
                          const type = e.target.value as typeof spec.type;
                          update({
                            type,
                            min: undefined,
                            max: undefined,
                            minLength: undefined,
                            maxLength: undefined,
                          });
                        }}
                      >
                        <option value="string">String</option>
                        <option value="integer">Integer</option>
                        <option value="number">Number</option>
                        <option value="boolean">Boolean</option>
                        <option value="null">Null</option>
                        <option value="json">List / object (JSON)</option>
                      </select>
                    </label>
                    {spec.type !== "null" && (
                      <label className="parameter-nullable">
                        <input
                          type="checkbox"
                          checked={!!spec.allowNull}
                          onChange={(e) =>
                            update({ allowNull: e.target.checked })
                          }
                        />{" "}
                        Allow no value (null)
                      </label>
                    )}
                    {spec.type === "string" ? (
                      <>
                        <label>
                          Minimum length
                          <input
                            type="number"
                            min="0"
                            max="16384"
                            value={spec.minLength ?? ""}
                            onChange={(e) =>
                              update({
                                minLength:
                                  e.target.value === ""
                                    ? undefined
                                    : Number(e.target.value),
                              })
                            }
                          />
                        </label>
                        <label>
                          Maximum length
                          <input
                            type="number"
                            min="0"
                            max="16384"
                            value={spec.maxLength ?? ""}
                            onChange={(e) =>
                              update({
                                maxLength:
                                  e.target.value === ""
                                    ? undefined
                                    : Number(e.target.value),
                              })
                            }
                          />
                        </label>
                      </>
                    ) : ["integer", "number"].includes(spec.type) ? (
                      <>
                        <label>
                          Minimum
                          <input
                            value={spec.min ?? ""}
                            onChange={(e) =>
                              update({ min: e.target.value || undefined })
                            }
                          />
                        </label>
                        <label>
                          Maximum
                          <input
                            value={spec.max ?? ""}
                            onChange={(e) =>
                              update({ max: e.target.value || undefined })
                            }
                          />
                        </label>
                      </>
                    ) : null}
                    {spec.allowNull && spec.type !== "null" && (
                      <label className="parameter-nullable">
                        <input
                          type="checkbox"
                          checked={editing.parameters[name]?.type === "null"}
                          onChange={(e) => {
                            const parameters = { ...editing.parameters };
                            if (e.target.checked)
                              parameters[name] = { type: "null", value: "" };
                            else delete parameters[name];
                            setEditing({ ...editing, parameters });
                          }}
                        />{" "}
                        Default to no value (null)
                      </label>
                    )}
                    <label>
                      Default value
                      <ParameterValueInput
                        label={`${name} default value`}
                        parameter={{
                          type:
                            spec.allowNull &&
                            editing.parameters[name]?.type === "null"
                              ? "null"
                              : spec.type,
                          value: editing.parameters[name]?.value || "",
                        }}
                        onChange={(value) => {
                          const parameters = { ...editing.parameters };
                          if (
                            value === "" &&
                            spec.type !== "string" &&
                            spec.type !== "null"
                          )
                            delete parameters[name];
                          else parameters[name] = { type: spec.type, value };
                          setEditing({ ...editing, parameters });
                        }}
                      />
                    </label>
                  </fieldset>
                );
              })}
              {error && (
                <p className="error" role="alert">
                  <ErrorText message={error} />
                </p>
              )}
              <div className="saved-query-actions">
                <button type="button" onClick={() => setEditing(null)}>
                  Cancel
                </button>
                <button type="button" onClick={save}>
                  Save query
                </button>
              </div>
            </div>
          )}
          {queries.length === 0 && !editing && (
            <p className="saved-queries-empty">
              No saved queries in this project.
            </p>
          )}
        </>
      )}
      {/* The dataset's own queries run without a project; changing them needs one. */}
      <div className="saved-query-list">
        {queries.map((item) => (
          <div className="saved-query-row" key={item.id}>
            <div className="saved-query-main">
              <strong title={item.name}>{item.name}</strong>
              <small>
                {item.language === "sql" ? "SQL · " : ""}
                {item.nodeType ? `${item.nodeType} nodes` : "Global"}
              </small>
              <code title={item.query}>{item.query.replace(/\s+/g, " ")}</code>
              {needsNode(item) && (
                <small>
                  Select a {item.nodeType} and run from Properties → Saved
                  queries
                </small>
              )}
            </div>
            {deleting === item.id ? (
              <div className="saved-query-actions">
                <span>Delete?</span>
                <button
                  type="button"
                  onClick={() => {
                    onChange(queries.filter((query) => query.id !== item.id));
                    setDeleting(null);
                    if (editing?.id === item.id) setEditing(null);
                  }}
                >
                  Delete
                </button>
                <button type="button" onClick={() => setDeleting(null)}>
                  Cancel
                </button>
              </div>
            ) : (
              <div className="saved-query-actions">
                <button
                  type="button"
                  onClick={() => onLoad(item)}
                  title={`Load ${item.name}`}
                >
                  Load
                </button>
                {/* This panel has no node to bind $nodeKey to. */}
                {!needsNode(item) && (
                  <button
                    type="button"
                    onClick={() => onRun(item)}
                    title={`Run ${item.name}`}
                  >
                    <FontAwesomeIcon icon={faPlay} />
                  </button>
                )}
                {hasProject && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setEditing({
                          ...item,
                          parameters: { ...item.parameters },
                        });
                        setDeleting(null);
                        setError("");
                      }}
                      title={`Edit ${item.name}`}
                    >
                      <FontAwesomeIcon icon={faPen} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleting(item.id)}
                      title={`Delete ${item.name}`}
                    >
                      <FontAwesomeIcon icon={faTrash} />
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}
