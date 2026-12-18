// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NodeActions } from "./NodeActions";

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("draws a lone action as a full ring, with no saved queries item", async () => {
  const run = vi.fn();
  await act(async () =>
    root.render(
      <NodeActions
        x={0}
        y={0}
        title="Ada"
        actions={[{ id: "explore", label: "Explore graph", symbol: "◎", run }]}
        onClose={() => {}}
      />,
    ),
  );
  const items = container.querySelectorAll('[role="menuitem"]');
  expect([...items].map((i) => i.getAttribute("aria-label"))).toEqual([
    "Explore graph",
  ]);
  // Two half arcs on each radius; a single arc with equal ends would draw nothing.
  expect(items[0].querySelector("path")!.getAttribute("d")).toMatch(
    /A 102 102 .*A 102 102 .*A 38 38 .*A 38 38/,
  );
  await act(async () =>
    (items[0] as SVGGElement).dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    ),
  );
  expect(run).toHaveBeenCalledOnce();
});
