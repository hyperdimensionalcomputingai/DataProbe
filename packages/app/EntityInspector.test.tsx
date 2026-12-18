// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EntityInspector } from "./ProbeApp";
import type { Entity, Source } from "./types";

const float = {
  name: "item",
  dataType: "Float32",
  nullable: true,
  children: [],
};
const source = {
  workspace: { appearance: {} },
  tables: [
    {
      name: "people",
      fields: [
        {
          name: "embedding",
          dataType: "FixedSizeList(8 x Float32)",
          nullable: true,
          children: [float],
        },
        { name: "name", dataType: "Utf8", nullable: true, children: [] },
      ],
    },
  ],
} as unknown as Source;
const entity: Entity = {
  id: "person:1",
  label: "Person",
  table: "people",
  key: 1,
  properties: { embedding: [0.5, 0.25, 0, 0, 0, 0, 0, 0.125], name: "Ada" },
  source: null,
  target: null,
};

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

it("lists embeddings last and hides their values until asked", async () => {
  await act(async () =>
    root.render(
      <EntityInspector entity={entity} source={source} rpc={vi.fn()} />,
    ),
  );
  const keys = [...container.querySelectorAll(".property-key strong")].map(
    (k) => k.textContent,
  );
  expect(keys).toEqual(["name", "embedding"]);
  expect(container.textContent).not.toContain("0.125");
  const toggle = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Show 8 values",
  )!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await act(async () => toggle.click());
  expect(container.textContent).toContain("0.125");
  expect(toggle.textContent).toBe("Hide values");
});
