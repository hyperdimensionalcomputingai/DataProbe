import { useState } from "react";
import type {
  CompiledExpansion,
  Entity,
  ExpansionPattern,
  QueryResult,
  Source,
} from "./types";
import { neighborChoices, neighborPattern } from "./exploration";
import { ErrorText } from "./ErrorText";
export function NeighborRead({
  source,
  entity,
  compile,
  preview,
  onAdd,
}: {
  source: Source;
  entity: Entity;
  compile: (p: ExpansionPattern) => Promise<CompiledExpansion>;
  preview: (p: CompiledExpansion) => Promise<QueryResult>;
  onAdd: (g: QueryResult["graph"]) => unknown;
}) {
  const choices = neighborChoices(source.mapping!, entity),
    [choice, setChoice] = useState("0"),
    [limitText, setLimitText] = useState("20"),
    [field, setField] = useState(""),
    [value, setValue] = useState(""),
    [operator, setOperator] =
      useState<ExpansionPattern["filters"][number]["operator"]>("eq"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [query, setQuery] = useState("");
  const clampLimit = (raw: string) =>
    Math.max(1, Math.min(100, Math.round(Number(raw) || 20)));
  const selected = choices[Number(choice)],
    node = source.mapping?.nodes.find((n) => n.label === selected?.target),
    fields = source.tables.find((t) => t.name === node?.table)?.fields || [];
  return (
    <details className="neighbor-read">
      <summary>Fetch connected records</summary>
      <p>
        {source.sampleScope || "Pinned local source"}. Fetching follows existing
        query and graph limits.
      </p>
      <label>
        Connection
        <select
          value={choice}
          onChange={(e) => {
            setChoice(e.target.value);
            setField("");
          }}
        >
          {choices.map((c, i) => (
            <option key={i} value={i}>
              {c.direction === "out" ? "→" : "←"} {c.label} · {c.target}
            </option>
          ))}
        </select>
      </label>
      <label>
        Maximum paths
        <input
          type="number"
          min="1"
          max="100"
          value={limitText}
          onChange={(e) => setLimitText(e.target.value)}
          onBlur={() => setLimitText(String(clampLimit(limitText)))}
        />
      </label>
      <label>
        Neighbor property
        <select value={field} onChange={(e) => setField(e.target.value)}>
          <option value="">No property condition</option>
          {fields.map((f) => (
            <option key={f.name}>{f.name}</option>
          ))}
        </select>
      </label>
      {field && (
        <>
          <select
            aria-label="Neighbor condition"
            value={operator}
            onChange={(e) =>
              setOperator(
                e.target
                  .value as ExpansionPattern["filters"][number]["operator"],
              )
            }
          >
            <option value="eq">Equals</option>
            <option value="gt">Greater than</option>
            <option value="lt">Less than</option>
            <option value="contains">Contains text</option>
          </select>
          <input
            aria-label="Neighbor condition value"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </>
      )}
      <button
        disabled={!selected || busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            const limit = clampLimit(limitText);
            setLimitText(String(limit));
            const p = neighborPattern(entity, selected, limit);
            if (field) {
              const type = fields.find((f) => f.name === field)?.dataType || "";
              p.filters.push({
                targetId: "neighbor",
                property: field,
                operator,
                value: {
                  type:
                    type.startsWith("Int") || type.startsWith("UInt")
                      ? "integer"
                      : type.startsWith("Float")
                        ? "number"
                        : type === "Boolean"
                          ? "boolean"
                          : "string",
                  value,
                },
              });
            }
            const compiled = await compile(p);
            setQuery(compiled.query);
            const result = await preview(compiled);
            onAdd(result.graph);
          } catch (e) {
            setError(String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        Fetch and add connected records
      </button>
      {query && (
        <details>
          <summary>Executed query</summary>
          <pre>{query}</pre>
        </details>
      )}
      {error && (
        <p role="alert">
          <ErrorText message={error} />
        </p>
      )}
    </details>
  );
}
