import { useEffect, useRef } from "react";
import { EditorView, keymap } from "@codemirror/view";
import {
  StreamLanguage,
  HighlightStyle,
  syntaxHighlighting,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { cypher } from "@codemirror/legacy-modes/mode/cypher";
import { standardSQL } from "@codemirror/legacy-modes/mode/sql";
import { Prec } from "@codemirror/state";
import { acceptCompletion } from "@codemirror/autocomplete";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { basicSetup } from "codemirror";
import type { Mapping, QueryLanguage, Table } from "./types";
import { schemaCompletions, sqlCompletions } from "./query-completion";

/** A syntax error the engine reported for `query`, at its 1-based line and character column. */
export type QueryMark = {
  query: string;
  line: number;
  column: number;
  message: string;
};

/** Editor offsets of the word at an engine position; empty at the end of a line. */
export function markRange(doc: string, line: number, column: number) {
  const lines = doc.split("\n"),
    index = Math.min(Math.max(line, 1), lines.length) - 1,
    // The engine counts characters; CodeMirror counts UTF-16 units.
    before = [...lines[index]].slice(0, column - 1).join(""),
    from =
      lines.slice(0, index).reduce((sum, text) => sum + text.length + 1, 0) +
      before.length,
    word = /^\w+|^\S/.exec(lines[index].slice(before.length))?.[0] ?? "";
  return { from, to: from + word.length };
}

/** CodeMirror owns text editing; the enclosing workspace owns execution and results. */
export function QueryEditor({
  value,
  language = "cypher",
  onChange,
  onRun,
  onSave,
  onHistory,
  onFullscreen,
  onFormat,
  mapping = null,
  tables = [],
  mark = null,
}: {
  value: string;
  language?: QueryLanguage;
  onChange: (value: string) => void;
  onRun: () => void;
  onSave?: () => void;
  onHistory?: () => void;
  onFullscreen?: () => void;
  onFormat?: () => void;
  mapping?: Mapping | null;
  tables?: Table[];
  mark?: QueryMark | null;
}) {
  const host = useRef<HTMLDivElement>(null),
    view = useRef<EditorView | null>(null),
    callbacks = useRef({
      onChange,
      onRun,
      onSave,
      onHistory,
      onFullscreen,
      onFormat,
      value,
      mapping,
      tables,
    });
  callbacks.current = {
    onChange,
    onRun,
    onSave,
    onHistory,
    onFullscreen,
    onFormat,
    value,
    mapping,
    tables,
  };
  useEffect(() => {
    if (!host.current) return;
    const mode = StreamLanguage.define(
      language === "sql" ? standardSQL : cypher,
    );
    const complete = language === "sql" ? sqlCompletions : schemaCompletions;
    view.current = new EditorView({
      doc: callbacks.current.value,
      parent: host.current,
      extensions: [
        basicSetup,
        lintGutter(),
        mode,
        mode.data.of({
          autocomplete: (context: {
            state: { doc: { toString(): string } };
            pos: number;
            explicit: boolean;
          }) =>
            complete(
              context.state.doc.toString(),
              context.pos,
              callbacks.current.mapping,
              callbacks.current.tables,
              context.explicit,
            ),
        }),
        syntaxHighlighting(
          HighlightStyle.define([
            { tag: tags.keyword, color: "var(--syntax-keyword)" },
            { tag: tags.string, color: "var(--syntax-string)" },
            { tag: tags.number, color: "var(--syntax-number)" },
            { tag: tags.variableName, color: "var(--text)" },
            { tag: tags.typeName, color: "var(--syntax-type)" },
            { tag: tags.comment, color: "var(--muted)" },
          ]),
        ),
        Prec.highest(
          keymap.of([
            { key: "Tab", run: acceptCompletion },
            {
              key: "Mod-s",
              run: () => {
                callbacks.current.onSave?.();
                return true;
              },
            },
            {
              key: "Mod-r",
              run: () => {
                callbacks.current.onHistory?.();
                return true;
              },
            },
            {
              key: "Mod-e",
              run: () => {
                callbacks.current.onFullscreen?.();
                return true;
              },
            },
            {
              key: "Alt-Shift-f",
              run: () => {
                callbacks.current.onFormat?.();
                return true;
              },
            },
            {
              key: "Ctrl-Shift-f",
              run: () => {
                callbacks.current.onFormat?.();
                return true;
              },
            },
            {
              key: "Mod-Enter",
              run: () => {
                callbacks.current.onRun();
                return true;
              },
            },
          ]),
        ),
        EditorView.updateListener.of((update) => {
          if (
            update.docChanged &&
            update.state.doc.toString() !== callbacks.current.value
          )
            callbacks.current.onChange(update.state.doc.toString());
        }),
        EditorView.contentAttributes.of({
          "aria-label": language === "sql" ? "SQL query" : "Cypher query",
        }),
        EditorView.theme(
          {
            "&": {
              backgroundColor: "var(--editor-bg)",
              color: "var(--text)",
              height: "100%",
            },
            ".cm-scroller": {
              fontFamily: "ui-monospace, SFMono-Regular, monospace",
              fontSize: "12px",
            },
            ".cm-gutters": {
              backgroundColor: "var(--editor-bg)",
              color: "var(--muted)",
              border: "none",
            },
            ".cm-activeLine": { backgroundColor: "var(--editor-active)" },
            ".cm-activeLineGutter": { backgroundColor: "var(--editor-active)" },
            "&.cm-focused": { outline: "none" },
            ".cm-cursor": { borderLeftColor: "var(--focus)" },
          },
          { dark: true },
        ),
      ],
    });
    return () => {
      view.current?.destroy();
      view.current = null;
    };
  }, [language]);
  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== value) {
      const sel = editor.state.selection.main;
      const clamp = (pos: number) => Math.min(pos, value.length);
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: value },
        selection: { anchor: clamp(sel.anchor), head: clamp(sel.head) },
      });
    }
  }, [value]);
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const text = editor.state.doc.toString();
    // Any edit makes the position stale, so the mark shows only on the text that failed.
    const diagnostics =
      mark && mark.query === text
        ? [
            {
              ...markRange(text, mark.line, mark.column),
              severity: "error" as const,
              message: mark.message,
            },
          ]
        : [];
    editor.dispatch(setDiagnostics(editor.state, diagnostics));
  }, [mark, value, language]);
  return <div className="query-editor" ref={host} />;
}
