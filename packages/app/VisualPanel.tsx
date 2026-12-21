import { useEffect, useState } from "react";
import type { Field, Source } from "./types";
import { emptyVisual, type VisualSettings } from "./graph-interactions";
import { ErrorText, type ShownError } from "./ErrorText";
import { InfoTip } from "./InfoTip";

/** Show nested physical paths exactly as expressions must reference them. */
function fieldPaths(fields: Field[], prefix = "n"): string[] {
  return fields.flatMap((field) => {
    const path = `${prefix}.${field.name}`;
    return [path, ...fieldPaths(field.children, path)];
  });
}
/** An expression example built from the selected type's own fields. */
export function exampleExpression(fields: Field[], key?: string): string {
  const leaves = fields.filter((f) => !f.children.length);
  const numeric = leaves.find(
    (f) => f.name !== key && /^(U?Int|Float|Decimal)/.test(f.dataType),
  );
  if (numeric)
    return `CASE WHEN n.${numeric.name} < 30 THEN 'Under 30' ELSE '30 and over' END`;
  const text = leaves.find((f) => /Utf8|String/.test(f.dataType));
  return text ? `toUpper(n.${text.name})` : "";
}
/** Visual groups and scalar projections are local interpretation metadata, separate from graph mappings. */
export function VisualPanel({
  source,
  onChange,
  onApply,
  busy,
  onCancel,
  error,
  appliedCount,
}: {
  source: Source;
  error?: ShownError;
  appliedCount: number;
  onChange: (v: VisualSettings) => void;
  onApply: () => void;
  busy: boolean;
  onCancel: () => void;
}) {
  const visual = source.workspace.visual || emptyVisual();
  const [label, setLabel] = useState(source.mapping?.nodes[0]?.label || ""),
    [property, setProperty] = useState(""),
    [value, setValue] = useState(""),
    [name, setName] = useState(""),
    [expression, setExpression] = useState("");
  useEffect(() => {
    const nodes = source.mapping?.nodes;
    if (!nodes?.length) {
      if (label) {
        setLabel("");
        setProperty("");
      }
      return;
    }
    if (!nodes.some((n) => n.label === label)) {
      setLabel(nodes[0].label);
      setProperty("");
    }
  }, [source.mapping, label]);
  const node = source.mapping?.nodes.find((n) => n.label === label);
  const table = source.tables.find((t) => t.name === node?.table);
  const example = exampleExpression(table?.fields || [], node?.key);
  return (
    <div className="visual-panel">
      {error && (
        <p role="alert">
          <ErrorText message={error} />
        </p>
      )}
      {appliedCount > 0 && (
        <p role="status">
          Calculated virtual values for {appliedCount} loaded nodes.
        </p>
      )}
      <p className="muted">
        Both work on loaded records and never change Lance data or the schema.
      </p>
      <label>
        Node type
        <select
          value={label}
          onChange={(e) => {
            setLabel(e.target.value);
            setProperty("");
          }}
        >
          {source.mapping?.nodes.map((n) => (
            <option key={n.label}>{n.label}</option>
          ))}
        </select>
      </label>
      <div className="parameter-help-heading">
        <h3>Group matching nodes</h3>
        <InfoTip label="About groups" below>
          <strong>Groups</strong>
          <p>
            Double-click a group to show its members. Double-click empty group
            fill or click the stage to collapse it.
          </p>
          <p>
            Counts describe loaded members only. When rules overlap, the first
            matching group wins. Up to ten groups save with a named project.
          </p>
        </InfoTip>
      </div>
      <div className="tool-actions">
        <label>
          Property
          <select
            value={property}
            onChange={(e) => setProperty(e.target.value)}
          >
            <option value="">Choose property</option>
            {table?.fields
              .filter((f) => !f.children.length)
              .map((f) => (
                <option key={f.name}>{f.name}</option>
              ))}
            {visual.properties
              .filter((p) => p.label === label)
              .map((p) => (
                <option key={p.name}>{p.name}</option>
              ))}
          </select>
        </label>
        <label>
          Matching value
          <input
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={
              property ? `A ${property} value` : "Choose a property first"
            }
          />
        </label>
        <button
          disabled={busy || !property || visual.groups.length >= 10}
          onClick={() =>
            onChange({
              ...visual,
              groups: [
                ...visual.groups,
                { id: crypto.randomUUID(), label, property, value },
              ],
            })
          }
        >
          Add group
        </button>
      </div>
      {visual.groups.map((g) => (
        <div className="local-definition" key={g.id}>
          <strong>
            {g.label}.{g.property} = {g.value}
          </strong>
          <button
            disabled={busy}
            onClick={() =>
              onChange({
                ...visual,
                groups: visual.groups.filter((x) => x.id !== g.id),
              })
            }
          >
            Remove group
          </button>
        </div>
      ))}
      <div className="parameter-help-heading">
        <h3>Virtual properties</h3>
        <InfoTip label="About virtual properties" below>
          <strong>Virtual properties</strong>
          <p>
            One scalar Cypher expression over <code>n</code>, using physical
            fields of {label || "the node type"}:{" "}
            <code>{fieldPaths(table?.fields || []).join(", ") || "none"}</code>.
            Expressions can't reference other virtual properties or add fields
            to the schema.
          </p>
          {example && (
            <p>
              Example: <code>{example}</code>
            </p>
          )}
          <p>
            Evaluation uses the real query engine and its limits. Values are
            transient: refresh after a new sample or query. Definitions save
            with a named project, and label templates in Appearance can use
            them.
          </p>
        </InfoTip>
      </div>
      <label>
        Property name
        <input
          value={name}
          placeholder="e.g. age_bin"
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>
        Cypher expression
        <textarea
          rows={4}
          placeholder={example}
          value={expression}
          onChange={(e) => setExpression(e.target.value)}
        />
      </label>
      <button
        disabled={
          busy ||
          !label ||
          !name ||
          !expression ||
          visual.properties.length >= 10
        }
        onClick={() => {
          onChange({
            ...visual,
            properties: [
              ...visual.properties,
              { id: crypto.randomUUID(), label, name, expression },
            ],
          });
        }}
      >
        Add virtual property
      </button>
      {visual.properties.map((p) => (
        <div className="local-definition" key={p.id}>
          <strong>
            {p.label}.{p.name}
          </strong>
          <code>{p.expression}</code>
          <button
            disabled={busy}
            onClick={() =>
              onChange({
                ...visual,
                properties: visual.properties.filter((x) => x.id !== p.id),
              })
            }
          >
            Remove property
          </button>
        </div>
      ))}
      <button disabled={busy} onClick={onApply}>
        Refresh virtual properties on loaded nodes
      </button>
      {busy && <button onClick={onCancel}>Cancel visual calculation</button>}
    </div>
  );
}

export function DisplayLabels({
  style,
  onChange,
}: {
  style: import("./types").Appearance;
  onChange: (s: import("./types").Appearance) => void;
}) {
  const [display, setDisplay] = useState(style.displayTemplate || ""),
    [subtitle, setSubtitle] = useState(style.subtitleTemplate || "");
  useEffect(() => {
    setDisplay(style.displayTemplate || "");
    setSubtitle(style.subtitleTemplate || "");
  }, [style.displayTemplate, style.subtitleTemplate]);
  return (
    <>
      <label className="field-label">
        Display label template
        <textarea
          rows={3}
          maxLength={2000}
          placeholder="{name} · {id}"
          value={display}
          onChange={(e) => setDisplay(e.target.value)}
        />
      </label>
      <label className="field-label">
        Sub-display label template
        <textarea
          rows={2}
          maxLength={2000}
          placeholder="{city|upper}"
          value={subtitle}
          onChange={(e) => setSubtitle(e.target.value)}
        />
      </label>
      <button
        onClick={() =>
          onChange({
            ...style,
            displayTemplate: display || null,
            subtitleTemplate: subtitle || null,
          })
        }
      >
        Save label templates
      </button>
      <p className="small muted">
        {
          "Combine {name} {id}, spaces and literal text. Filters: {name|upper}, {name|lower}, {name|trim}. Templates can also reference evaluated virtual properties."
        }
      </p>
    </>
  );
}
