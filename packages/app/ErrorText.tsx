import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faCircleInfo } from "@fortawesome/free-solid-svg-icons";
import { useState } from "react";

/** Text to show, with the raw error one click away when the service sent one. */
export type ShownError = string | { text: string; detail?: string };

/** A failed RPC. Its message is the text to show; an engine error adds `kind`, `detail` and a syntax error's `line` and `column`. */
export type RpcError = Error & {
  kind?: string;
  detail?: string;
  line?: number;
  column?: number;
};

/** Turn the service's error body (or a bare string) into a thrown Error that keeps its fields. */
export function rpcError(body: unknown): RpcError {
  const { error, ...fields } = (
    body && typeof body === "object" ? body : { error: body }
  ) as Record<string, unknown>;
  return Object.assign(new Error(String(error ?? "Request failed")), fields);
}

/** An engine error shows its own short text without the "Error:" prefix; anything else shows as before. */
export function shownError(e: unknown): ShownError {
  const { kind, message, detail } = e as RpcError;
  if (kind) return { text: message, detail };
  return String(e);
}

/** Known raw service errors read as plain sentences; the original text stays one click away. */
export function friendlyError(message: string): {
  text: string;
  detail?: string;
} {
  const rules: [RegExp, string][] = [
    [
      /unknown field `|missing field `/,
      "This file or saved setting was written by a different DataProbe version.",
    ],
    [
      /Source session changed/,
      "The dataset was reopened elsewhere. Close this dialog and try again.",
    ],
    [
      /Unknown operation/,
      "DataProbe's local service is out of date. Run just start web to restart it.",
    ],
  ];
  // lance-csr names a column `<var>__<prop>` and also lists table-qualified duplicates.
  const missing =
    /No field named (\w+?)__(\w+)\. Valid fields are (.+?)\.(?:\s|$)/.exec(
      message,
    );
  if (missing) {
    // shortcut: splits at the first `__`, so a variable named with `__` reads oddly; fine until lance-csr reports plain names.
    const [, variable, property, fields] = missing;
    const prefix = `${variable}__`;
    const properties = fields
      .split(", ")
      .filter((field) => field.startsWith(prefix))
      .map((field) => field.slice(prefix.length));
    if (properties.length)
      return {
        text: `${variable} has no property "${property}". Its properties are: ${properties.join(", ")}.`,
        detail: message,
      };
  }
  // Newer lance-csr suggests one close match instead of listing every field.
  const suggested =
    /No field named (\w+?)__(\w+)\. Did you mean '\1__(\w+)'\?/.exec(message);
  if (suggested) {
    const [, variable, property, suggestion] = suggested;
    return {
      text: `${variable} has no property "${property}". Did you mean "${suggestion}"?`,
      detail: message,
    };
  }
  const match = rules.find(([pattern]) => pattern.test(message));
  return match ? { text: match[1], detail: message } : { text: message };
}

export function ErrorText({ message }: { message: ShownError }) {
  const friendly = friendlyError(
      typeof message === "string" ? message : message.text,
    ),
    text = friendly.text,
    detail = (typeof message !== "string" && message.detail) || friendly.detail;
  const [open, setOpen] = useState(false);
  return (
    <>
      {text}
      {detail && (
        <>
          {" "}
          <button
            type="button"
            className="error-more"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <FontAwesomeIcon icon={faCircleInfo} />
            {open ? "Less Info" : "More Info"}
          </button>
          {open && <code className="error-detail">{detail}</code>}
        </>
      )}
    </>
  );
}
