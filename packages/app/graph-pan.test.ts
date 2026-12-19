// @vitest-environment jsdom
import { expect, it } from "vitest";
import { panOnRightDrag } from "./graph-interactions";

it("pans by the dragged distance over the zoom, only for a right-drag on the canvas", () => {
  let centre = { x: 10, y: 20 };
  const graph = {
    centerAt: ((x?: number, y?: number) =>
      x === undefined ? centre : (centre = { x, y: y! })) as never,
    zoom: () => 2,
  };
  const canvas = document.createElement("canvas");
  const down = { clientX: 100, clientY: 100, target: canvas };
  const move = (x: number, y: number) =>
    window.dispatchEvent(
      new MouseEvent("pointermove", { clientX: x, clientY: y }),
    );

  panOnRightDrag({ ...down, button: 0 }, graph);
  panOnRightDrag({ ...down, button: 2, target: document.body }, graph);
  move(140, 80);
  expect(centre).toEqual({ x: 10, y: 20 });

  panOnRightDrag({ ...down, button: 2 }, graph);
  move(140, 80);
  expect(centre).toEqual({ x: -10, y: 30 });
  window.dispatchEvent(new MouseEvent("pointerup"));
  move(200, 200);
  expect(centre).toEqual({ x: -10, y: 30 });
});
