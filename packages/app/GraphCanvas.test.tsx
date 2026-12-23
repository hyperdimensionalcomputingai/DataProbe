// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GraphCanvas } from "./GraphCanvas";
import { linkMidpoint } from "./graph-data";
import type { Entity, Graph, Source } from "./types";

vi.mock("./MapBasemap", () => ({ MapBasemap: () => null }));

/** The latest props given to the mocked ForceGraph, for calling its drawing callbacks. */
const drawn = vi.hoisted(() => ({ props: {} as any }));
// Keep the real canvas controller and action menu; replace only canvas rendering.
vi.mock("react-force-graph-2d", () => ({
  default: (props: {
    graphData: Graph;
    onNodeRightClick: (node: Entity, event: MouseEvent) => void;
    onNodeDragEnd: (node: Entity & { x?: number; y?: number }) => void;
  }) => {
    const { graphData, onNodeRightClick, onNodeDragEnd } = props;
    drawn.props = props;
    return (
      <>
        <button
          onClick={() =>
            onNodeRightClick(graphData.nodes[0], new MouseEvent("contextmenu"))
          }
        >
          Open node menu
        </button>
        <button
          onClick={() =>
            onNodeDragEnd(Object.assign(graphData.nodes[0], { x: 120, y: 90 }))
          }
        >
          Drag node
        </button>
      </>
    );
  },
}));
const source: Source = {
  sessionId: "test",
  sourceId: "test",
  name: "test",
  path: "/test",
  diagnostic: null,
  tables: [],
  mapping: null,
  workspace: { revision: 0, mapping: null, appearance: {} },
};
const graph: Graph = {
  nodes: ["a", "b", "c"].map((id) => ({
    id,
    label: "Person",
    table: "people",
    key: id,
    properties: {},
    source: null,
    target: null,
  })),
  edges: [],
  truncated: false,
};
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe() {
        this.callback(
          [{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function openMenu(
  ids: string[],
  overrides: Partial<ComponentProps<typeof GraphCanvas>> = {},
) {
  const findPath = vi.fn();
  await act(async () =>
    root.render(
      <GraphCanvas
        graph={graph}
        source={source}
        selected={null}
        selectedIds={ids}
        onSelect={() => {}}
        theme="dark"
        onFindPath={findPath}
        {...overrides}
      />,
    ),
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>("button")!.click(),
  );
  return findPath;
}
it("keeps Find path available alongside actions on two selected nodes", async () => {
  const findPath = await openMenu(["a", "b"]);
  expect(
    container.querySelector('[role="menu"][aria-label="Selection of 2"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[aria-label="Expand all · 2"]'),
  ).not.toBeNull();
  const path = container.querySelector(
    '[role="menuitem"][aria-label="Find path"]',
  );
  expect(path).not.toBeNull();
  expect(path!.getAttribute("aria-disabled")).toBe("false");
  await act(async () =>
    path!.dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );
  expect(findPath).toHaveBeenCalledWith(["a", "b"]);
  expect(container.querySelector('[role="menu"]')).toBeNull();
});
it.each([{ ids: ["a"] }, { ids: ["a", "b", "c"] }])(
  "disables Find path for selection $ids",
  async ({ ids }) => {
    const findPath = await openMenu(ids);
    const path = container.querySelector(
      '[role="menuitem"][aria-label^="Find path:"]',
    );
    expect(path).not.toBeNull();
    expect(path!.getAttribute("aria-disabled")).toBe("true");
    await act(async () =>
      path!.dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );
    expect(findPath).not.toHaveBeenCalled();
  },
);

const mapProps = {
  savedLayout: "map" as const,
  graph: {
    ...graph,
    nodes: graph.nodes.map((node, i) => ({
      ...node,
      properties: { lat: 47 + i, lon: -122 },
    })),
  },
  source: {
    ...source,
    workspace: {
      ...source.workspace,
      appearance: {
        Person: {
          icon: "person",
          color: "#ff9900",
          size: 12,
          display: "name",
          latitude: "lat",
          longitude: "lon",
        },
      },
    },
  },
};
const edge = (id: string, source: string, target: string) => ({
  ...graph.nodes[0],
  id,
  label: "KNOWS",
  source,
  target,
});
const hitContext = () => ({
  beginPath: vi.fn(),
  moveTo: vi.fn(),
  lineTo: vi.fn(),
  quadraticCurveTo: vi.fn(),
  bezierCurveTo: vi.fn(),
  arc: vi.fn(),
  fill: vi.fn(),
  stroke: vi.fn(),
  lineWidth: 0,
});
it("separates overlapping map hit areas without changing the projected coordinates", async () => {
  await openMenu([], mapProps);
  const { graphData, onZoom, nodePointerAreaPaint } = drawn.props;
  const [a, b, c] = graphData.nodes;
  const original = graphData.nodes.map(({ x, y }: { x: number; y: number }) => [
    x,
    y,
  ]);
  const hit = (n: typeof a) => {
    const ctx = hitContext();
    nodePointerAreaPaint(n, "#000001", ctx);
    return ctx.arc.mock.calls[0];
  };
  onZoom({ k: 4, x: 0, y: 0 });
  const points = [hit(a), hit(b), hit(c)];
  for (const [i, [x, y, r]] of points.entries())
    for (const [u, v, s] of points.slice(i + 1))
      expect(Math.hypot(x - u, y - v)).toBeGreaterThan(r + s);
  expect(graphData.nodes.map(({ x, y }: typeof a) => [x, y])).toEqual(original);
  onZoom({ k: 4096, x: 0, y: 0 });
  expect([a, b, c].map((n) => hit(n).slice(0, 2))).toEqual(original);
});
it("box selects the displayed map callout even when two records share a coordinate", async () => {
  const onMultiSelect = vi.fn();
  await openMenu([], {
    ...mapProps,
    onMultiSelect,
    graph: {
      ...graph,
      nodes: graph.nodes
        .slice(0, 2)
        .map((n) => ({ ...n, properties: { lat: 47, lon: -122 } })),
      edges: [edge("knows", "a", "b")],
    },
  });
  const { ref, graphData, onZoom, nodePointerAreaPaint } = drawn.props;
  const [a, b] = graphData.nodes;
  onZoom({ k: 4, x: 0, y: 0 });
  const ctx = hitContext();
  nodePointerAreaPaint(b, "#000001", ctx);
  const [x, y] = ctx.arc.mock.calls[0];
  expect(x).not.toBe(a.x);
  ref.current = {
    graph2ScreenCoords: (x: number, y: number) => ({ x: x * 4, y: y * 4 }),
    pauseAnimation: vi.fn(),
    resumeAnimation: vi.fn(),
  };
  const canvas = container.querySelector(".graph-canvas")!;
  Object.assign(canvas, {
    setPointerCapture: vi.fn(),
    hasPointerCapture: () => false,
  });
  for (const type of ["pointerdown", "pointermove", "pointerup"]) {
    const d = type === "pointerdown" ? -6 : 6;
    await act(async () => {
      canvas.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          ctrlKey: true,
          clientX: x * 4 + d,
          clientY: y * 4 + d,
        }),
      );
    });
  }
  expect(onMultiSelect).toHaveBeenLastCalledWith(["b"]);
});
const paintContext = () => ({
  ...hitContext(),
  save: vi.fn(),
  restore: vi.fn(),
  translate: vi.fn(),
  rotate: vi.fn(),
  closePath: vi.fn(),
  scale: vi.fn(),
  measureText: () => ({ width: 30 }),
  strokeText: vi.fn(),
  fillText: vi.fn(),
});
it("moves the name above a marker if the next marker blocks it below", async () => {
  vi.stubGlobal("Path2D", class {});
  await openMenu([], mapProps);
  const { graphData, onRenderFramePre, nodeCanvasObject } = drawn.props;
  const [a, b, c] = graphData.nodes;
  // At this zoom the centres are 48 screen pixels apart.
  const scale = 48 / (a.y - b.y);
  const ctx = paintContext();
  onRenderFramePre(ctx, scale);
  nodeCanvasObject(c, ctx, scale);
  expect(ctx.fillText).toHaveBeenCalledOnce();
  expect(ctx.fillText.mock.calls[0][2]).toBeLessThan(c.y * scale);
});
it("keeps most of a short canvas available when fitting a graph", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe() {
        this.callback(
          [{ contentRect: { width: 720, height: 140 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      disconnect() {}
    },
  );
  await openMenu([]);
  const { graphData, ref } = drawn.props;
  graphData.nodes.forEach((n: Entity, i: number) =>
    Object.assign(n, { x: 0, y: i * 50 }),
  );
  const zoom = vi.fn();
  ref.current = { zoom, centerAt: vi.fn(), resumeAnimation: vi.fn() };
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Fit graph"]')!
      .click(),
  );
  expect(zoom.mock.calls[0][0]).toBeGreaterThan(0.5);
});
it("hides a Force relationship label over a third node until it moves away", async () => {
  await openMenu([]);
  const { graphData, onRenderFramePre, linkCanvasObject, onRenderFramePost } =
    drawn.props;
  const [a, b, c] = graphData.nodes;
  Object.assign(a, { x: 0, y: 0 });
  Object.assign(b, { x: 200, y: 0 });
  for (const scale of [1, 3]) {
    const frame = (y: number) => {
      const ctx = paintContext();
      onRenderFramePre(ctx, scale);
      // The force simulation advances after onRenderFramePre.
      Object.assign(c, { x: 100, y });
      linkCanvasObject(
        { source: a, target: b, entity: edge("knows", "a", "b") },
        ctx,
        scale,
      );
      onRenderFramePost(ctx, scale);
      return ctx.fillText;
    };
    expect(frame(-10 / scale)).not.toHaveBeenCalled();
    expect(frame(80)).toHaveBeenCalledWith("KNOWS", 100 * scale, -5);
  }
});
it("reserves room for the count above a Force group even when the icon is clear", async () => {
  await openMenu([]);
  const { graphData, onRenderFramePre, linkCanvasObject, onRenderFramePost } =
    drawn.props;
  const [a, b, c] = graphData.nodes;
  Object.assign(a, { x: 0, y: 0 });
  Object.assign(b, { x: 200, y: 0 });
  Object.assign(c, { x: 74, y: 24 });
  const frame = () => {
    const ctx = paintContext();
    onRenderFramePre(ctx, 1);
    linkCanvasObject(
      { source: a, target: b, entity: edge("knows", "a", "b") },
      ctx,
      1,
    );
    onRenderFramePost(ctx, 1);
    return ctx.fillText;
  };
  expect(frame()).toHaveBeenCalledWith("KNOWS", 100, -5);
  Object.assign(c, { group: { members: ["c", "d"] }, schemaCount: 2 });
  expect(frame()).not.toHaveBeenCalled();
});
it("keeps relationship labels off map markers", async () => {
  await openMenu([], mapProps);
  const { graphData, onRenderFramePre, linkCanvasObject, onRenderFramePost } =
    drawn.props;
  const [a, b] = graphData.nodes;
  const ctx = paintContext();
  onRenderFramePre(ctx, 4);
  linkCanvasObject(
    { source: a, target: b, entity: edge("knows", "a", "b") },
    ctx,
    4,
  );
  onRenderFramePost(ctx, 4);
  expect(ctx.fillText).not.toHaveBeenCalled();
});
it("draws self-relationships on Map as clickable loops of a fixed screen size", async () => {
  await openMenu([], {
    ...mapProps,
    graph: {
      ...mapProps.graph,
      edges: [edge("loop", "a", "a"), edge("line", "a", "b")],
    },
  });
  const {
    graphData,
    linkCurvature,
    linkPointerAreaPaint,
    nodePointerAreaPaint,
    onZoom,
  } = drawn.props;
  const [loop, line] = graphData.links;
  const at = Object.assign(graphData.nodes[0], { x: 80, y: 180 });
  loop.source = loop.target = line.source = at;
  line.target = graphData.nodes[1];
  for (const scale of [4, 4096]) {
    // Hit areas are painted after a zoom but before the frame it causes.
    onZoom({ k: scale, x: 0, y: 0 });
    const node = hitContext();
    nodePointerAreaPaint(at, "#000002", node, scale);
    expect(node.arc.mock.calls[0][2] * scale).toBeCloseTo(15);
    expect(linkCurvature(line)).toBe(0);
    // force-graph puts a loop's control points 70 graph units per unit of curvature away.
    const reach = linkCurvature(loop) * 70;
    const controls = [at.x, at.y - reach, at.x + reach, at.y];
    const tip = linkMidpoint(at, at, controls);
    // The type's size is 12, plus 20 pixels of clearance.
    expect(Math.hypot(tip.x - at.x, tip.y - at.y) * scale).toBeCloseTo(32);
    const ctx = hitContext();
    linkPointerAreaPaint(
      { ...loop, __controlPoints: controls },
      "#000001",
      ctx,
      scale,
    );
    expect(ctx.bezierCurveTo).toHaveBeenCalledWith(...controls, at.x, at.y);
    expect(ctx.lineWidth * scale).toBeCloseTo(8);
    expect(ctx.stroke).toHaveBeenCalledOnce();
  }
});
it("bends only the later relationships between two records on Map", async () => {
  await openMenu([], {
    ...mapProps,
    graph: {
      ...mapProps.graph,
      edges: [edge("first", "a", "b"), edge("second", "a", "b")],
    },
  });
  const { graphData, linkCurvature, linkPointerAreaPaint } = drawn.props;
  const [a, b] = graphData.nodes;
  for (const link of graphData.links)
    Object.assign(link, { source: a, target: b });
  const [first, second] = graphData.links;
  expect(linkCurvature(first)).toBe(0);
  expect(linkCurvature(second)).toBeGreaterThan(0);
  const ctx = hitContext();
  linkPointerAreaPaint(
    { ...second, __controlPoints: [81, 179] },
    "#000001",
    ctx,
    4,
  );
  expect(ctx.quadraticCurveTo).toHaveBeenCalledWith(81, 179, b.x, b.y);
});
it("gives every relationship within one coordinate its own loop on Map", async () => {
  // Three records in one place, one drawn larger: two self-relationships and two between records.
  const person = mapProps.source.workspace.appearance.Person;
  await openMenu([], {
    ...mapProps,
    source: {
      ...mapProps.source,
      workspace: {
        ...mapProps.source.workspace,
        appearance: { Person: person, Site: { ...person, size: 24 } },
      },
    },
    graph: {
      ...mapProps.graph,
      nodes: mapProps.graph.nodes.map((node) => ({
        ...node,
        label: node.id === "c" ? "Site" : "Person",
        properties: { lat: 47, lon: -122 },
      })),
      edges: [
        edge("1", "c", "c"),
        edge("2", "a", "a"),
        edge("3", "a", "b"),
        edge("4", "b", "c"),
      ],
    },
  });
  const { graphData, linkCurvature, onZoom } = drawn.props;
  onZoom({ k: 8, x: 0, y: 0 });
  const byId = new Map(graphData.nodes.map((n: Entity) => [n.id, n]));
  const reach = graphData.links.map((link: any) => {
    link.source = byId.get(link.source);
    link.target = byId.get(link.target);
    const d = linkCurvature(link) * 70;
    const at = link.target;
    const tip = linkMidpoint(at, at, [at.x, at.y - d, at.x + d, at.y]);
    return Math.round(Math.hypot(tip.x - at.x, tip.y - at.y) * 8);
  });
  expect(reach).toEqual([44, 56, 68, 80]);
});
it.each([{ ids: ["a"] }, { ids: ["a", "b"] }])(
  "keeps map coordinates fixed for selection $ids",
  async ({ ids }) => {
    const onPositionsChange = vi.fn();
    await openMenu(ids, { ...mapProps, onPositionsChange });
    const pins = [...container.querySelectorAll('[role="menuitem"]')].filter(
      (item) => /^(Unpin|Pin)/.test(item.getAttribute("aria-label") || ""),
    );
    expect(pins).toHaveLength(1);
    for (const pin of pins) {
      expect(pin.getAttribute("aria-disabled")).toBe("true");
      await act(async () =>
        pin.dispatchEvent(new MouseEvent("click", { bubbles: true })),
      );
    }
    expect(onPositionsChange).not.toHaveBeenCalled();
  },
);

it("drags into a new positions map so Undo keeps the old pins", async () => {
  const before = { b: { x: 1, y: 2 } };
  const onPositionsChange = vi.fn();
  await act(async () =>
    root.render(
      <GraphCanvas
        graph={graph}
        source={source}
        selected={null}
        selectedIds={[]}
        onSelect={() => {}}
        theme="dark"
        restoredPositions={before}
        onPositionsChange={onPositionsChange}
      />,
    ),
  );
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === "Drag node")!
      .click(),
  );
  expect(before).toEqual({ b: { x: 1, y: 2 } });
  expect(onPositionsChange).toHaveBeenCalledWith({
    a: { x: 120, y: 90 },
    b: { x: 1, y: 2 },
  });
});

it("hovers without selecting, then switches with one click and clears on Escape", async () => {
  vi.useFakeTimers();
  try {
    const onMultiSelect = vi.fn(),
      onSelect = vi.fn(),
      onContextSelect = vi.fn();
    await act(async () =>
      root.render(
        <GraphCanvas
          graph={graph}
          source={source}
          selected="a"
          selectedIds={["a", "c"]}
          theme="dark"
          onSelect={onSelect}
          onContextSelect={onContextSelect}
          onMultiSelect={onMultiSelect}
        />,
      ),
    );
    const canvas = container.querySelector(".graph-canvas")!;
    const hover = () => {
      canvas.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
      drawn.props.onNodeHover(drawn.props.graphData.nodes[1]);
    };
    const escape = () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    const menu = () => container.querySelector('[role="menu"]');
    await act(async () => {
      hover();
      vi.advanceTimersByTime(499);
    });
    expect(menu()).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(2);
    });
    // A hover outside the multi-selection must offer only single-node actions.
    expect(menu()?.querySelector('[aria-label="Pin"]')).not.toBeNull();
    expect(menu()?.querySelector('[aria-label="Hide"]')).not.toBeNull();
    expect(onMultiSelect).not.toHaveBeenCalled();
    await act(async () => {
      escape();
    });
    expect(menu()).toBeNull();
    expect(onContextSelect).not.toHaveBeenCalled();
    await act(async () => {
      drawn.props.onNodeClick(
        drawn.props.graphData.nodes[1],
        new MouseEvent("click"),
      );
    });
    expect(onMultiSelect).toHaveBeenLastCalledWith(["b"]);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "b" }));

    const dialog = document.createElement("dialog");
    const close = document.createElement("button");
    dialog.append(close);
    container.append(dialog);
    dialog.open = true;
    await act(async () => {
      close.focus();
      close.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(onMultiSelect).toHaveBeenLastCalledWith(["b"]);
    expect(onContextSelect).not.toHaveBeenCalled();
    dialog.remove();

    await act(async () => {
      escape();
    });
    expect(onMultiSelect).toHaveBeenLastCalledWith([]);
    expect(onContextSelect).toHaveBeenLastCalledWith(null);
    for (const event of [
      "wheel",
      "pointerdown",
      "pointerout",
      "pointercancel",
    ]) {
      await act(async () => {
        hover();
        canvas.dispatchEvent(new MouseEvent(event, { bubbles: true }));
        vi.advanceTimersByTime(550);
      });
      expect(menu()).toBeNull();
    }
    await act(async () => {
      hover();
      canvas.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
      vi.advanceTimersByTime(550);
    });
    expect(menu()).toBeNull();
    await act(async () => {
      // No second onNodeHover when re-entering over the same hit.
      canvas.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      vi.advanceTimersByTime(501);
    });
    expect(menu()).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
