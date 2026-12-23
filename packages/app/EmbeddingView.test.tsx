// @vitest-environment jsdom
import { act, useImperativeHandle, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EmbeddingView } from "./EmbeddingView";
import type { Source } from "./types";

const canvas = vi.hoisted(() => ({
  background: () => {},
  stop: () => {},
  centerAt: vi.fn(),
  zoomToFit: vi.fn(),
}));
vi.mock("./EmbeddingPlot3D", () => ({ default: () => null }));
// Canvas drawing needs a browser; the stand-in lists each point as a button.
vi.mock("react-force-graph-2d", () => ({
  default: ({
    onBackgroundClick,
    onEngineStop,
    ref,
    graphData,
    onNodeClick,
    onNodeHover,
  }: {
    onBackgroundClick: () => void;
    onEngineStop: () => void;
    ref: Ref<unknown>;
    graphData: { nodes: { id: number; name: string }[] };
    onNodeHover: (n: { id: number } | null) => void;
    onNodeClick: (n: { id: number }) => void;
  }) => {
    canvas.background = onBackgroundClick;
    canvas.stop = onEngineStop;
    useImperativeHandle(ref, () => ({
      graph2ScreenCoords: () => ({ x: 10, y: 10 }),
      zoomToFit: canvas.zoomToFit,
      centerAt: canvas.centerAt,
      zoom: () => 1,
    }));
    return graphData.nodes.map((n) => (
      <button
        key={n.id}
        onPointerMove={() => onNodeHover(n)}
        onPointerLeave={() => onNodeHover(null)}
        onClick={() => onNodeClick(n)}
      >
        point {n.name}
      </button>
    ));
  },
}));

const float = {
  name: "item",
  dataType: "Float32",
  nullable: true,
  children: [],
};
const source = {
  sessionId: "s",
  workspace: { appearance: {} },
  tables: [
    {
      name: "people",
      rows: 2,
      fields: [
        {
          name: "embedding",
          dataType: "FixedSizeList(8 x Float32)",
          nullable: true,
          children: [float],
        },
      ],
    },
  ],
  mapping: { nodes: [{ label: "Person", table: "people" }], edges: [] },
} as unknown as Source;
const summary = {
  table: "people",
  column: "embedding",
  dimension: 8,
  stored: "Float32",
  label: "Person",
  total: 2,
  loaded: 2,
  skipped: 0,
  sampled: false,
  budgetMib: 512,
  explained: [0.5, 0.3, 0.2],
  colourable: [],
  colourBy: null,
  points: {
    i: [0, 1],
    name: ["Ada", "Grace"],
    x: [1, -1],
    y: [0, 0],
    z: [0, 0],
  },
};
const row = (i: number, name: string) => ({
  point: {
    i,
    row: i,
    name,
    id: JSON.stringify(["people", "Person", i + 1]),
    rank: null,
    x: 0,
    y: 0,
    z: 0,
  },
  vector: {
    dimension: 8,
    stored: "Float32",
    norm: 1,
    positive: 0.5,
    first: [],
  },
  nearest: [],
});

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // Report a real plot size so the plot renders.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private report: () => void) {}
      observe() {
        this.report();
      }
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("acts only on the clicked point's record while it loads", async () => {
  let finishGrace!: (value: unknown) => void;
  const grace = new Promise((resolve) => (finishGrace = resolve));
  const rpc = vi.fn(async (op: string, body?: Record<string, unknown>) => {
    if (op === "embedding-open") return summary;
    if (op === "embedding-nearest")
      return body?.i === 0 ? row(0, "Ada") : grace;
    return null;
  });
  const onShowInGraph = vi.fn();
  await act(async () =>
    root.render(
      <EmbeddingView
        source={source}
        theme="dark"
        rpc={rpc as never}
        onProperties={() => {}}
        onShowInGraph={onShowInGraph}
      />,
    ),
  );
  const point = (name: string) =>
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent === `point ${name}`,
    )!;
  const explore = () =>
    container.querySelector<SVGGElement>('[role="menuitem"]')!;
  const click = (element: Element) =>
    act(async () =>
      element.dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );

  await click(point("Ada"));
  expect(explore().getAttribute("aria-disabled")).toBe("false");

  // Ada's record is still loaded while Grace's is read.
  await click(point("Grace"));
  expect(
    container.querySelector('[role="menu"]')!.getAttribute("aria-label"),
  ).toBe("Grace");
  expect(explore().getAttribute("aria-disabled")).toBe("true");
  await click(explore());
  expect(onShowInGraph).not.toHaveBeenCalled();

  await act(async () => finishGrace(row(1, "Grace")));
  expect(explore().getAttribute("aria-disabled")).toBe("false");
  await click(explore());
  expect(onShowInGraph).toHaveBeenCalledOnce();
  expect(onShowInGraph.mock.calls[0][0]).toMatchObject({
    id: JSON.stringify(["people", "Person", 2]),
    key: 2,
  });
});

it("opens a hover action for the right row without selecting it and closes on the first move outside", async () => {
  const rpc = vi.fn(async (op: string) =>
    op === "embedding-open" ? summary : row(0, "Ada"),
  );
  const onShowInGraph = vi.fn();
  await act(async () =>
    root.render(
      <EmbeddingView
        source={source}
        theme="dark"
        rpc={rpc as never}
        onProperties={() => {}}
        onShowInGraph={onShowInGraph}
      />,
    ),
  );
  vi.useFakeTimers();
  try {
    const point = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "point Ada",
    )!;
    const move = (x: number) =>
      point.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: x }),
      );
    await act(async () => {
      move(0);
      vi.advanceTimersByTime(300);
      move(1);
      vi.advanceTimersByTime(201);
    });
    expect(
      container.querySelector('[role="menu"]')?.getAttribute("aria-label"),
    ).toBe("Ada");
    expect(container.querySelector("h2")?.textContent).not.toBe("Ada");
    expect(
      container
        .querySelector('[role="menuitem"]')
        ?.getAttribute("aria-disabled"),
    ).toBe("false");
    await act(async () => {
      move(140);
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a locked Colour by column across embedding switches and skips missing columns", async () => {
  const multiSource = {
    sessionId: "s",
    workspace: { appearance: {} },
    tables: [
      {
        name: "people",
        rows: 2,
        fields: [
          {
            name: "vec_a",
            dataType: "FixedSizeList(8 x Float32)",
            nullable: true,
            children: [float],
          },
          {
            name: "vec_b",
            dataType: "FixedSizeList(8 x Float32)",
            nullable: true,
            children: [float],
          },
        ],
      },
      {
        name: "papers",
        rows: 2,
        fields: [
          {
            name: "vec_p",
            dataType: "FixedSizeList(8 x Float32)",
            nullable: true,
            children: [float],
          },
        ],
      },
    ],
    mapping: { nodes: [{ label: "Person", table: "people" }], edges: [] },
  } as unknown as Source;

  const makeSummary = (
    table: string,
    column: string,
    colourable: string[],
    colourBy: string | null,
  ) => ({
    ...summary,
    table,
    column,
    colourable,
    colourBy,
  });
  const makeGroups = (column: string) => ({
    column,
    values: ["true", "false"],
    counts: [1, 1],
    distinct: 2,
    ranks: [0, 1],
  });

  const groupCalls: Array<{
    table: string;
    column: string;
    colourBy: string;
  }> = [];
  let resolveVecB!: (value: unknown) => void;
  const vecBOpen = new Promise((resolve) => (resolveVecB = resolve));

  const rpc = vi.fn(async (op: string, body?: Record<string, unknown>) => {
    if (op === "embedding-open") {
      if (body?.column === "vec_a") {
        return makeSummary("people", "vec_a", ["id", "is_laureate"], "id");
      }
      if (body?.column === "vec_b") {
        return vecBOpen;
      }
      if (body?.column === "vec_p") {
        return makeSummary("papers", "vec_p", ["doc_id"], "doc_id");
      }
    }
    if (op === "embedding-groups") {
      groupCalls.push({
        table: String(body?.table),
        column: String(body?.column),
        colourBy: String(body?.colourBy),
      });
      return makeGroups(String(body?.colourBy));
    }
    return null;
  });

  await act(async () =>
    root.render(
      <EmbeddingView
        source={multiSource}
        theme="dark"
        rpc={rpc as never}
        onProperties={() => {}}
        onShowInGraph={() => {}}
      />,
    ),
  );

  const selects = () => container.querySelectorAll("select");
  const columnSelect = () => selects()[0] as HTMLSelectElement;
  const colourSelect = () => selects()[1] as HTMLSelectElement;
  const lockButton = () =>
    container.querySelector<HTMLButtonElement>(".embedding-lock")!;

  const changeSelect = (el: HTMLSelectElement, value: string) =>
    act(async () => {
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const click = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

  // Initial load picks default colourBy ("id").
  expect(colourSelect().value).toBe("id");
  expect(groupCalls).toEqual([
    { table: "people", column: "vec_a", colourBy: "id" },
  ]);

  // Select custom column and lock it.
  await changeSelect(colourSelect(), "is_laureate");
  expect(groupCalls.at(-1)).toEqual({
    table: "people",
    column: "vec_a",
    colourBy: "is_laureate",
  });
  await click(lockButton());
  expect(lockButton().getAttribute("aria-pressed")).toBe("true");

  // Switch to vec_b: no embedding-groups call while vec_b is still loading.
  const callsBeforeSwitch = groupCalls.length;
  await changeSelect(columnSelect(), "1");
  expect(groupCalls.length).toBe(callsBeforeSwitch);

  // When vec_b resolves, it keeps "is_laureate" and skips default "id".
  await act(async () =>
    resolveVecB(makeSummary("people", "vec_b", ["id", "is_laureate"], "id")),
  );
  expect(colourSelect().value).toBe("is_laureate");
  expect(groupCalls.slice(callsBeforeSwitch)).toEqual([
    { table: "people", column: "vec_b", colourBy: "is_laureate" },
  ]);

  // Switch to papers.vec_p (no "is_laureate"): no embedding-groups call is made.
  const callsBeforeMissing = groupCalls.length;
  await changeSelect(columnSelect(), "2");
  expect(colourSelect().value).toBe("is_laureate");
  expect(
    colourSelect().selectedOptions[0]?.textContent?.includes("not in table"),
  ).toBe(true);
  expect(groupCalls.length).toBe(callsBeforeMissing);

  // Unlock and switch back to vec_a: reverts to default "id".
  await click(lockButton());
  expect(lockButton().getAttribute("aria-pressed")).toBe("false");
  await changeSelect(columnSelect(), "0");
  expect(colourSelect().value).toBe("id");
  expect(groupCalls.at(-1)).toEqual({
    table: "people",
    column: "vec_a",
    colourBy: "id",
  });
});

it("jumps to an unloaded row without opening filters and leaves search available", async () => {
  const calls: { op: string; body?: Record<string, unknown> }[] = [];
  let handledCount = 0;
  const summaryWithText = {
    ...summary,
    colourable: ["id", "name"],
    textColumns: ["name"],
    searchColumn: "name",
    keyColumn: "id",
  };
  const rpc = async <T,>(op: string, body?: Record<string, unknown>) => {
    calls.push({ op, body });
    if (op === "embedding-open") return summaryWithText as T;
    if (op === "embedding-find") {
      return {
        total: 1,
        shown: 1,
        drawnMatches: 0,
        drawnBits: "",
        matches: [
          {
            i: null,
            row: 42,
            name: "Niels Bohr",
            id: JSON.stringify(["people", "Person", 42]),
            rank: null,
            x: 0.4,
            y: -0.2,
            z: 0.1,
            loaded: false,
            drawn: false,
            values: [42],
          },
        ],
        unloadedCapped: false,
        unindexed: [],
      } as T;
    }
    if (op === "embedding-nearest") {
      return {
        ...row(0, "Niels Bohr"),
        point: {
          ...row(0, "Niels Bohr").point,
          i: null,
          row: 42,
          loaded: false,
        },
      } as T;
    }
    return undefined as T;
  };

  await act(async () => {
    root.render(
      <EmbeddingView
        source={source}
        theme="dark"
        rpc={rpc}
        onProperties={() => {}}
        onShowInGraph={() => {}}
        focusRequest={{
          table: "people",
          condition: { field: "id", operator: "equals", value: "42" },
          name: "Niels Bohr",
          label: "Person",
        }}
        onFocusRequestHandled={() => {
          handledCount += 1;
        }}
      />,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

  const findCall = calls.find((c) => c.op === "embedding-find");
  expect(findCall?.body?.conditions).toEqual([
    { field: "id", operator: "equals", value: "42" },
  ]);
  expect(handledCount).toBe(1);
  const nearestCall = calls.find((c) => c.op === "embedding-nearest");
  expect(nearestCall?.body?.row).toBe(42);
  expect(nearestCall?.body?.i).toBeUndefined();
  expect(container.querySelector("h2")?.textContent).toBe("Niels Bohr");
  expect(container.querySelector(".embedding-jump")?.textContent).toContain(
    "Niels Bohr",
  );
  expect(container.querySelector(".embedding-find")).not.toBeNull();
  expect(container.querySelector(".embedding-find-panel")).toBeNull();

  // The new 2D canvas must centre the retained point without another lookup.
  const switchTo = (mode: string) =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === mode)!
        .click(),
    );
  await switchTo("3D");
  canvas.centerAt.mockClear();
  await switchTo("2D");
  expect(canvas.centerAt).toHaveBeenCalledTimes(1);
  canvas.zoomToFit.mockClear();
  canvas.stop();
  expect(canvas.zoomToFit).not.toHaveBeenCalled();
  expect(calls.filter((c) => c.op === "embedding-find")).toHaveLength(1);

  await switchTo("2D");
  // Escape ends the jump without clearing the selection or moving the camera.
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(container.querySelector(".embedding-jump")).toBeNull();
  expect(container.querySelector(".embedding-find")).not.toBeNull();
  expect(container.querySelector("h2")?.textContent).toBe("Niels Bohr");
  expect(canvas.centerAt).toHaveBeenCalledTimes(1);
  expect(
    container.querySelectorAll(".embedding-find-chips button").length,
  ).toBe(0);
});

it("shows persistent Search box, Enter hint with zero suggestions, and clears stale results on edit", async () => {
  const summaryWithText = {
    ...summary,
    colourable: ["id", "name", "tag"],
    textColumns: ["name", "tag"],
    searchColumn: "name",
    keyColumn: "id",
  };
  const rpc = async <T,>(op: string) => {
    if (op === "embedding-open") return summaryWithText as T;
    if (op === "embedding-suggest") {
      return { column: "name", suggestions: [], more: false } as T;
    }
    if (op === "embedding-find") {
      return {
        total: 1,
        shown: 1,
        drawnMatches: 1,
        drawnBits: "AQ==",
        matches: [
          {
            i: 0,
            row: 0,
            name: "Ada",
            id: JSON.stringify(["people", "Person", 1]),
            rank: null,
            x: 1,
            y: 0,
            z: 0,
            loaded: true,
            values: ["Ada"],
          },
        ],
        unloadedCapped: false,
        unindexed: [],
      } as T;
    }
    if (op === "embedding-nearest") return row(0, "Ada") as T;
    return undefined as T;
  };

  await act(async () => {
    root.render(
      <EmbeddingView
        source={source}
        theme="dark"
        rpc={rpc}
        onProperties={() => {}}
        onShowInGraph={() => {}}
      />,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

  const input = container.querySelector<HTMLInputElement>(
    'input[placeholder="Search"]',
  )!;
  expect(input).not.toBeNull();
  expect(container.textContent).not.toContain("Find points");

  // Type a term with zero loaded suggestions: Enter hint still appears.
  await act(async () => {
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(input, "unloaded");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.querySelectorAll('input[type="search"]').length).toBe(1);
  expect(container.textContent).toContain("Press Enter to search all rows");

  await act(async () => {
    await new Promise((r) => setTimeout(r, 180));
  });
  expect(container.textContent).toContain("No matches among loaded rows.");

  // Press Enter to search the whole table.
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(container.querySelector(".embedding-search-count")?.textContent).toBe(
    "1 match",
  );

  // Changing search text invalidates the old result immediately.
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(input, "different");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.querySelector(".embedding-search-count")).toBeNull();
  expect(container.querySelector(".embedding-match-list")).toBeNull();
});

it("ignores late in-flight search responses and clears stale suggestions immediately on edit", async () => {
  const summaryWithText = {
    ...summary,
    colourable: ["id", "name"],
    textColumns: ["name"],
    searchColumn: "name",
    keyColumn: "id",
  };
  let resolveFind!: (v: unknown) => void;
  const nearestCalls: unknown[] = [];
  const rpc = async <T,>(op: string, body?: Record<string, unknown>) => {
    if (op === "embedding-open") return summaryWithText as T;
    if (op === "embedding-suggest") {
      return {
        column: "name",
        suggestions: [{ i: 0, row: 0, value: "Ada", name: "Ada" }],
        more: false,
      } as T;
    }
    if (op === "embedding-find") {
      return new Promise<T>((res) => {
        resolveFind = (v) => res(v as T);
      });
    }
    if (op === "embedding-nearest") {
      nearestCalls.push(body);
      return row(0, "Ada") as T;
    }
    return undefined as T;
  };

  await act(async () => {
    root.render(
      <EmbeddingView
        source={source}
        theme="dark"
        rpc={rpc}
        onProperties={() => {}}
        onShowInGraph={() => {}}
      />,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

  const input = container.querySelector<HTMLInputElement>(
    'input[placeholder="Search"]',
  )!;
  const setValue = (val: string) => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(input, val);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  // Load suggestions for "Ada", then replace text and immediately press ArrowDown + Enter.
  await act(async () => {
    input.focus();
    setValue("Ada");
    await new Promise((r) => setTimeout(r, 180));
  });
  expect(container.querySelectorAll('[role="option"]').length).toBe(1);

  await act(async () => {
    setValue("zzzzz");
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
  // Must NOT have selected the stale "Ada" suggestion.
  expect(nearestCalls.length).toBe(0);

  // Now edit the text while the whole-table search for "zzzzz" is still in flight.
  await act(async () => {
    setValue("other");
  });

  // Resolving the superseded whole-table search must NOT select or show results.
  await act(async () => {
    resolveFind({
      total: 1,
      shown: 1,
      drawnMatches: 1,
      drawnBits: "AQ==",
      matches: [
        {
          i: 1,
          row: 1,
          name: "Grace",
          id: JSON.stringify(["people", "Person", 2]),
          rank: null,
          x: -1,
          y: 0,
          z: 0,
          loaded: true,
          values: ["Grace"],
        },
      ],
      unloadedCapped: false,
      unindexed: [],
    });
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(nearestCalls.length).toBe(0);
  expect(container.querySelector(".embedding-search-count")).toBeNull();
});

it("clears results and highlights when removing the final condition chip", async () => {
  const summaryNoText = {
    ...summary,
    colourable: ["id"],
    textColumns: [],
    searchColumn: null,
    keyColumn: "id",
  };
  const rpc = async <T,>(op: string) => {
    if (op === "embedding-open") return summaryNoText as T;
    if (op === "embedding-find") {
      return {
        total: 1,
        shown: 1,
        drawnMatches: 1,
        drawnBits: "AQ==",
        matches: [
          {
            i: 0,
            row: 0,
            name: "Ada",
            id: JSON.stringify(["people", "Person", 1]),
            rank: null,
            x: 1,
            y: 0,
            z: 0,
            loaded: true,
            values: [1],
          },
        ],
        unloadedCapped: false,
        unindexed: [],
      } as T;
    }
    if (op === "embedding-nearest") return row(0, "Ada") as T;
    return undefined as T;
  };

  await act(async () => {
    root.render(
      <EmbeddingView
        source={source}
        theme="dark"
        rpc={rpc}
        onProperties={() => {}}
        onShowInGraph={() => {}}
      />,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

  // Table with no text columns renders Filters button instead of text input.
  expect(container.querySelector('input[placeholder="Search"]')).toBeNull();
  const trigger = container.querySelector<HTMLButtonElement>(
    ".embedding-find-trigger",
  )!;
  await act(async () => trigger.click());

  const valInput = container.querySelector<HTMLInputElement>(
    'input[aria-label="Condition value"]',
  )!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(valInput, "1");
    valInput.dispatchEvent(new Event("input", { bubbles: true }));
    valInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(container.querySelector("h2")?.textContent).toBe("Ada");
  expect(trigger.textContent).toContain("1 match");

  // Removing the final condition chip clears results while keeping Ada selected.
  const chip = container.querySelector<HTMLButtonElement>(
    ".embedding-find-chips button",
  )!;
  await act(async () => chip.click());
  expect(trigger.textContent).toBe("Filters");
  expect(container.querySelector(".embedding-match-list")).toBeNull();
  expect(container.querySelector("h2")?.textContent).toBe("Ada");
});

it("follows a graph key across columns and ignores stale lookups and skipped rows", async () => {
  const people = source.tables[0];
  const multi = {
    ...source,
    tables: [
      { ...people, name: "other" },
      {
        ...people,
        fields: ["first", "second", "missing"].map((name) => ({
          ...people.fields[0],
          name,
        })),
      },
    ],
  };
  let resolveFirst!: (value: unknown) => void;
  const first = new Promise((resolve) => (resolveFirst = resolve));
  let openSecond!: (value: unknown) => void;
  const second = new Promise((resolve) => (openSecond = resolve));
  const rpc = vi.fn(async (op: string, body?: Record<string, unknown>) => {
    const column = body?.column;
    if (op === "embedding-open")
      return column === "second" ? second : { ...summary, column };
    if (op === "embedding-find") {
      expect(body?.conditions).toEqual([
        { field: "id", operator: "equals", value: "2" },
      ]);
      if (column === "first") return first;
      return { matches: column === "second" ? [row(1, "Grace").point] : [] };
    }
    if (op === "embedding-nearest") return row(1, "Grace");
  });
  await act(async () =>
    root.render(
      <EmbeddingView
        source={multi}
        theme="dark"
        rpc={rpc as never}
        onProperties={() => {}}
        onShowInGraph={() => {}}
        focusRequest={{
          table: "people",
          name: "Grace",
          label: "Person",
          condition: { field: "id", operator: "equals", value: "2" },
        }}
      />,
    ),
  );
  const picker = container.querySelector<HTMLSelectElement>(
    ".embedding-jump select",
  )!;
  expect(picker.options).toHaveLength(3);
  // The first lookup is still pending. Its fit must finish synchronously.
  canvas.zoomToFit.mockClear();
  canvas.stop();
  expect(canvas.zoomToFit).toHaveBeenCalledWith(0, 36);
  const change = (i: number) =>
    act(async () => {
      picker.selectedIndex = i;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
  await change(1);
  expect(rpc.mock.calls.filter(([op]) => op === "embedding-find")).toHaveLength(
    1,
  );
  await act(async () => openSecond({ ...summary, column: "second" }));
  expect(rpc).toHaveBeenCalledWith(
    "embedding-nearest",
    expect.objectContaining({ column: "second", i: 1 }),
  );
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === "point Ada")!
      .click(),
  );
  expect(container.querySelector(".embedding-jump")?.textContent).toContain(
    "Grace",
  );
  await act(async () => canvas.background());
  expect(container.querySelector('[role="menu"]')).toBeNull();
  expect(container.querySelector(".embedding-jump")).not.toBeNull();
  await change(2);
  await act(async () => resolveFirst({ matches: [row(0, "Ada").point] }));
  expect(container.textContent).toContain(
    "Grace has no complete vector in missing.",
  );
  expect(
    rpc.mock.calls.filter(([op]) => op === "embedding-nearest"),
  ).toHaveLength(2);
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>(".embedding-jump button")!
      .click(),
  );
  expect(container.querySelector(".embedding-jump")).toBeNull();
  expect(container.querySelector(".embedding-find")).not.toBeNull();
});

it("keeps Escape available after a point and background click during a jump", async () => {
  const rpc = async (op: string) => {
    if (op === "embedding-open") return summary;
    if (op === "embedding-find") return { matches: [row(0, "Ada").point] };
    if (op === "embedding-nearest") return row(0, "Ada");
  };
  await act(async () =>
    root.render(
      <EmbeddingView
        source={source}
        theme="dark"
        rpc={rpc as never}
        onProperties={() => {}}
        onShowInGraph={() => {}}
        focusRequest={{
          table: "people",
          name: "Ada",
          label: "Person",
          condition: { field: "id", operator: "equals", value: "1" },
        }}
      />,
    ),
  );
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === "point Ada")!
      .click(),
  );
  expect(container.querySelector('[role="menu"]')).not.toBeNull();
  await act(async () => canvas.background());
  expect(container.querySelector(".embedding-jump")).not.toBeNull();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(container.querySelector(".embedding-jump")).toBeNull();
});
