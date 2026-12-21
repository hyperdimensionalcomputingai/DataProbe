import { useState } from "react";
import { ParameterValueInput } from "./ParameterValueInput";
import type { Entity, QueryParameters, SavedQuery } from "./types";
import { checkedParameters, formFields } from "./saved-query-forms";
import { ErrorText } from "./ErrorText";
/** The same form is used by library and canvas actions; backend constraints are checked again on Run. */
export function QueryPrompt({
  saved,
  node,
  onRun,
  onCancel,
}: {
  saved: SavedQuery;
  node?: Entity | null;
  onRun: (values: QueryParameters) => void;
  onCancel: () => void;
}) {
  const fields = formFields(saved);
  const [values, setValues] = useState<QueryParameters>(() =>
      Object.fromEntries(
        Object.entries(fields).map(([name, s]) => [
          name,
          {
            type:
              s.allowNull && saved.parameters[name]?.type === "null"
                ? "null"
                : s.type,
            value: saved.parameters[name]?.value ?? "",
          },
        ]),
      ),
    ),
    [error, setError] = useState("");
  return (
    <form
      className="query-prompt"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          onRun(checkedParameters(saved, values, node));
        } catch (e) {
          setError(String(e));
        }
      }}
    >
      <p className="muted">{saved.name}</p>
      {node && (
        <p>
          Selected {node.label} · {String(node.key)}
        </p>
      )}
      {Object.entries(fields).map(([name, s]) => (
        <div className="query-parameter-field" key={name}>
          <span>{s.title || name}</span>
          <small>
            ${name} · {s.type}
          </small>
          {s.allowNull && (
            <label className="parameter-nullable">
              <input
                type="checkbox"
                aria-label={`No value for ${s.title || name}`}
                checked={values[name]?.type === "null"}
                onChange={(e) => {
                  setError("");
                  setValues({
                    ...values,
                    [name]: {
                      type: e.target.checked ? "null" : s.type,
                      value: "",
                    },
                  });
                }}
              />{" "}
              No value (null)
            </label>
          )}
          <ParameterValueInput
            autoFocus={name === Object.keys(fields)[0]}
            label={s.title || name}
            parameter={values[name]}
            required={
              s.type === "string"
                ? (s.minLength ?? 0) > 0
                : s.type !== "null" && values[name]?.type !== "null"
            }
            min={s.min}
            max={s.max}
            disabled={values[name]?.type === "null"}
            onChange={(value) => {
              setError("");
              setValues({ ...values, [name]: { type: s.type, value } });
            }}
          />
          {(s.min !== undefined || s.max !== undefined) && (
            <small>
              Allowed: {s.min ?? "no minimum"} to {s.max ?? "no maximum"}
            </small>
          )}
        </div>
      ))}
      {error && (
        <p role="alert">
          <ErrorText message={error} />
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary">
          Run saved query
        </button>
      </div>
    </form>
  );
}
