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

it("closes on leave only when asked, once the pointer has been inside the ring and left it", async () => {
  const onClose = vi.fn();
  const ring = (closeOnLeave: boolean) =>
    root.render(
      <NodeActions
        x={0}
        y={0}
        title="Ada"
        actions={[{ id: "explore", label: "Explore", symbol: "◎", run() {} }]}
        onClose={onClose}
        closeOnLeave={closeOnLeave}
      />,
    );
  // jsdom gives every box zero size at the origin, so "past the ring" is anything over 8px away.
  const move = (x: number) =>
    document.dispatchEvent(
      new MouseEvent("pointermove", { clientX: x, clientY: 0 }),
    );
  await act(async () => ring(false));
  move(50);
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => ring(true));
  // The ring moved away before the pointer reached it: moving outside doesn't close it yet.
  move(50);
  expect(onClose).not.toHaveBeenCalled();
  move(5);
  expect(onClose).not.toHaveBeenCalled();
  move(50);
  expect(onClose).toHaveBeenCalledOnce();
});
