// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProbeApp } from "./ProbeApp";
import type { Provider, Source } from "./types";

// These checks exercise opening decisions; canvas drawing and editor layout need a browser.
vi.mock("./GraphCanvas", () => ({
  GraphCanvas: () => <div>Graph canvas</div>,
}));
vi.mock("./EmbeddingView", () => ({
  EmbeddingView: ({
    onShowInGraph,
  }: {
    onShowInGraph: (entity: typeof ada) => void;
  }) => <button onClick={() => onShowInGraph(ada)}>Show in graph</button>,
}));
const ada = {
  id: "Person:1",
  label: "Person",
  table: "people",
  key: 1,
  properties: { name: "Ada" },
  source: null,
  target: null,
};
vi.mock("./QueryEditor", () => ({
  QueryEditor: ({ value }: { value: string }) => (
    <textarea aria-label="Cypher query" value={value} readOnly />
  ),
}));
const source: Source = {
  sessionId: "opened",
  sourceId: "data",
  name: "demo",
  path: "/data/demo",
  diagnostic: null,
  tables: [
    {
      name: "people",
      path: "/data/demo/people.lance",
      rows: 2,
      version: 1,
      fields: [
        { name: "id", dataType: "Int64", nullable: false, children: [] },
      ],
    },
    {
      name: "notes",
      path: "/data/demo/notes.lance",
      rows: 5,
      version: 3,
      fields: [
        { name: "text", dataType: "Utf8", nullable: true, children: [] },
      ],
    },
  ],
  mapping: {
    version: 1,
    nodes: [{ label: "Person", table: "people", key: "id", display: null }],
    edges: [],
  },
  workspace: { revision: 0, mapping: null, appearance: {} },
};
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  localStorage.clear();
  deleted = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name,
  )!;
let deleted = false;
function transport(prepare: Promise<unknown>) {
  const rpc = vi.fn(async (request: Record<string, unknown>) => {
    switch (request.op) {
      case "settings":
        return {
          theme: "dark",
          nodeLimit: 500,
          nodeDistance: 30,
          embeddingBudgetMib: 512,
        };
      case "sources":
        return {
          root: "/data",
          sources: [{ name: "demo", path: "/data/demo" }],
        };
      case "open":
        return source;
      case "review-status":
        return { validated: request.sessionId === "accepted", newTables: [] };
      case "review-prepare":
        return prepare;
      case "review-accept":
        return { ...source, sessionId: "accepted" };
      case "sample":
        return { nodes: [], edges: [] };
      case "inspect":
        return ada;
      case "neighbor-compile":
        return { query: "MATCH (n)--(m) RETURN n, m", parameters: {} };
      case "query":
        return { graph: { nodes: [ada], edges: [] }, truncated: false };
      case "cancel":
        return { cancelled: true };
      case "close":
        return null;
      case "projects":
        return deleted
          ? []
          : [{ id: "p1", name: "Fraud", path: "/data/projects/p1" }];
      case "project-delete":
        deleted = true;
        return null;
      default:
        throw new Error(`Unexpected operation ${request.op}`);
    }
  });
  return { rpc, provider: { mode: "Chrome", rpc } as Provider };
}
async function open(provider: Provider) {
  await act(async () => root.render(<ProbeApp provider={provider} />));
  await act(async () => button("Explore demo").click());
}

it("opens a clean mapping directly without mounting review", async () => {
  const { provider, rpc } = transport(
    Promise.resolve({
      mapping: source.mapping,
      findings: [],
      validationId: "clean",
    }),
  );
  await open(provider);
  expect(rpc.mock.calls.filter(([r]) => r.op === "review-accept")).toHaveLength(
    1,
  );
  expect(rpc.mock.calls.filter(([r]) => r.op === "sample")).toHaveLength(1);
  expect(rpc.mock.calls.some(([r]) => r.op === "review-discover")).toBe(false);
  expect(container.querySelector("dialog")).toBeNull();
});

it("opens review instead of the graph when an endpoint was guessed", async () => {
  const { provider, rpc } = transport(
    Promise.resolve({
      mapping: source.mapping,
      findings: [],
      validationId: "clean",
      guesses: [
        {
          table: source.mapping!.edges[0]?.table ?? "",
          column: "dst",
          nodeType: "Person",
          candidates: ["Person", "Team"],
          reason: "smallest",
        },
      ],
    }),
  );
  // jsdom has no modal dialogs; opening one is all this test needs.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  await open(provider);
  expect(rpc.mock.calls.some(([r]) => r.op === "review-accept")).toBe(false);
  expect(container.querySelector("dialog")).not.toBeNull();
});

it.each(["success", "error"])(
  "cancelling an opening check stays in schema when its response is a late %s",
  async (outcome) => {
    let resolve!: (value: unknown) => void, reject!: (error: Error) => void;
    const pending = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const { provider, rpc } = transport(pending);
    await open(provider);
    expect(button("Cancel check")).toBeDefined();
    await act(async () => button("Cancel check").click());
    await act(async () => {
      if (outcome === "success")
        resolve({
          mapping: source.mapping,
          findings: [],
          validationId: "late",
        });
      else reject(new Error("Operation cancelled"));
    });
    expect(container.textContent).toContain("Understand your graph");
    expect(container.querySelector("dialog")).toBeNull();
    expect(
      rpc.mock.calls.some(
        ([r]) =>
          r.op === "review-accept" ||
          r.op === "review-discover" ||
          r.op === "sample",
      ),
    ).toBe(false);
    expect(button("Cancel check")).toBeUndefined();
  },
);

it("says what it reopened, remembers it as recent, and closes back to the start screen", async () => {
  localStorage.setItem(
    "probe:last-open",
    JSON.stringify({ path: "/data/demo" }),
  );
  const { provider, rpc } = transport(
    Promise.resolve({
      mapping: source.mapping,
      findings: [],
      validationId: "clean",
    }),
  );
  await act(async () => root.render(<ProbeApp provider={provider} />));
  expect(container.textContent).toContain("Reopened demo");
  expect(JSON.parse(localStorage.getItem("probe:recent")!)).toEqual([
    { path: "/data/demo", name: "demo" },
  ]);
  await act(async () => button("Close dataset").click());
  expect(rpc.mock.calls.some(([r]) => r.op === "close")).toBe(true);
  expect(localStorage.getItem("probe:last-open")).toBeNull();
  expect(button("Explore demo")).toBeDefined();
  expect(button("Close dataset")).toBeUndefined();
});

it("drops a deleted project from the recent list", async () => {
  localStorage.setItem(
    "probe:recent",
    JSON.stringify([{ project: "p1", name: "Fraud" }]),
  );
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  const { provider } = transport(new Promise(() => {}));
  await act(async () => root.render(<ProbeApp provider={provider} />));
  expect(container.textContent).toContain("Recent project");
  await act(async () => button("Open dataset…").click());
  await act(async () => button("Delete").click());
  await act(async () => button("Delete project").click());
  expect(JSON.parse(localStorage.getItem("probe:recent")!)).toEqual([]);
  expect(container.textContent).not.toContain("Recent project");
});

it("shows the schema views only for a validated mapping", async () => {
  const { provider } = transport(
    Promise.resolve({
      mapping: source.mapping,
      findings: [],
      validationId: "clean",
    }),
  );
  await open(provider);
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Schema"]')!
      .click(),
  );
  expect(container.textContent).not.toContain("need a validated mapping");
  await act(async () => button("Tables").click());
  expect(container.querySelector('[data-table="people"]')).not.toBeNull();
  expect(localStorage.getItem("dataprobe:schema-view")).toBe("tables");
});

it("lists tables by their graph role, and counts every table on Schema", async () => {
  const { provider } = transport(
    Promise.resolve({
      mapping: source.mapping,
      findings: [],
      validationId: "clean",
    }),
  );
  await open(provider);
  const sidebar = container.querySelector(".sidebar")!.textContent!;
  expect(sidebar).not.toContain("NODE TYPES");
  expect(sidebar.indexOf("Nodes")).toBeLessThan(
    sidebar.indexOf("people · Person"),
  );
  expect(sidebar.indexOf("people · Person")).toBeLessThan(
    sidebar.indexOf("Unmapped"),
  );
  expect(sidebar.indexOf("Unmapped")).toBeLessThan(sidebar.indexOf("notes"));
  expect(
    container.querySelector('[aria-label="Schema"]')!.textContent,
  ).toContain("2");
  // A mapped row opens its type, with the table's version and rows.
  await act(async () => button("people · Person2").click());
  expect(container.textContent).toContain("Table version 1 · 2 rows");
});

it("asks for a review instead of drawing an unvalidated schema", async () => {
  let reject!: (error: Error) => void;
  const { provider } = transport(new Promise((_, no) => (reject = no)));
  await open(provider);
  await act(async () => button("Cancel check").click());
  await act(async () => reject(new Error("Operation cancelled")));
  expect(container.textContent).toContain(
    "The schema views need a validated mapping.",
  );
  expect(button("Review mapping")).toBeDefined();
  expect(button("Tables")).toBeUndefined();
});

it("returning to Embeddings clears the entity Show in graph selected", async () => {
  const { provider, rpc } = transport(
    Promise.resolve({
      mapping: source.mapping,
      findings: [],
      validationId: "clean",
    }),
  );
  await open(provider);
  const embeddings = () =>
    container.querySelector<HTMLButtonElement>(
      'button[aria-label="Embeddings"]',
    )!;
  const inspector = () => container.querySelector('[aria-label="Inspector"]');
  await act(async () => embeddings().click());
  await act(async () => button("Show in graph").click());
  expect(inspector()?.textContent).toContain("Ada");
  // It lands on the record's neighbourhood, not the whole loaded graph.
  expect(rpc).toHaveBeenCalledWith(
    expect.objectContaining({ op: "neighbor-compile", entityId: ada.id }),
  );
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await act(async () => embeddings().click());
  expect(inspector()).toBeNull();
});

it("lets the user's own open win over a slow reopen of the last project", async () => {
  localStorage.setItem("probe:last-open", JSON.stringify({ project: "old" }));
  let finishReopen: (value: Source) => void = () => {};
  let finishOpen: (value: Source) => void = () => {};
  const reopen = new Promise<Source>((resolve) => (finishReopen = resolve));
  const opened = new Promise<Source>((resolve) => (finishOpen = resolve));
  const { rpc } = transport(
    Promise.resolve({
      mapping: source.mapping,
      findings: [],
      validationId: "clean",
    }),
  );
  const provider = {
    mode: "Chrome",
    rpc: (request: Record<string, unknown>) =>
      request.op === "project-open"
        ? reopen
        : request.op === "open"
          ? opened
          : rpc(request),
  } as Provider;
  await open(provider);
  // The silent reopen lands while the user's own open is still running.
  await act(async () => finishReopen({ ...source, name: "Old project" }));
  await act(async () => finishOpen(source));
  expect(container.textContent).not.toContain("Reopened Old project");
  expect(container.textContent).not.toContain("Opening source");
  expect(button("Close dataset")).toBeDefined();
});
