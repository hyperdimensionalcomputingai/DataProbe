import { describe, expect, it } from "vitest";
import {
  embeddingColumns,
  groupPalette,
  hexToRgb,
  nameAlpha,
  pointScaleForCount,
} from "./embeddings";
import type { Field, Source } from "./types";

const field = (name: string, dataType: string, child?: string): Field => ({
  name,
  dataType,
  nullable: true,
  children: child
    ? [{ name: "item", dataType: child, nullable: true, children: [] }]
    : [],
});

describe("embeddingColumns", () => {
  it("finds fixed-size float lists, with the node label of mapped tables", () => {
    const source = {
      tables: [
        {
          name: "people",
          path: "",
          version: 1,
          rows: 3,
          fields: [
            field("id", "Int64"),
            field("embedding", "FixedSizeList(768 x Float32)", "Float32"),
            field("tags", "List(Utf8)", "Utf8"),
            field("codes", "FixedSizeList(4 x Int32)", "Int32"),
            field("location", "FixedSizeList(2 x Float64)", "Float64"),
          ],
        },
        {
          name: "vectors",
          path: "",
          version: 1,
          rows: null,
          fields: [field("hv", "FixedSizeList(10000 x Float16)", "Float16")],
        },
      ],
      mapping: {
        nodes: [{ label: "Person", table: "people", key: "id" }],
        edges: [],
      },
    } as unknown as Source;
    expect(embeddingColumns(source)).toEqual([
      {
        table: "people",
        column: "embedding",
        dimension: 768,
        rows: 3,
        label: "Person",
      },
      {
        table: "vectors",
        column: "hv",
        dimension: 10000,
        rows: null,
        label: undefined,
      },
    ]);
  });
});

describe("3D embedding helpers", () => {
  it("parses 6-digit and 3-digit hex colours into unit RGB", () => {
    expect(hexToRgb("#ff8000")).toEqual([1, 128 / 255, 0]);
    expect(hexToRgb("#0f8")).toEqual([0, 1, 136 / 255]);
    expect(hexToRgb("invalid")).toEqual([0.5, 0.5, 0.5]);
  });

  it("scales orb size down smoothly as point counts grow", () => {
    const small = pointScaleForCount(24);
    const medium = pointScaleForCount(500);
    const dense = pointScaleForCount(25000);
    expect(small).toBeGreaterThan(medium);
    expect(medium).toBeGreaterThan(dense);
    expect(dense).toBeGreaterThanOrEqual(0.42);
    expect(small).toBeLessThanOrEqual(1.45);
  });

  it("provides eight distinct hex colours for both light and dark themes", () => {
    expect(groupPalette.light).toHaveLength(8);
    expect(groupPalette.dark).toHaveLength(8);
    expect(new Set(groupPalette.light).size).toBe(8);
    expect(new Set(groupPalette.dark).size).toBe(8);
  });
});

it("names other points only once zoomed in past the fitted view, dimmer with a selection", () => {
  expect(nameAlpha(1, false)).toBe(0);
  expect(nameAlpha(1.45, false)).toBe(0);
  expect(nameAlpha(1.65, false)).toBeCloseTo(0.43);
  expect(nameAlpha(3, false)).toBeCloseTo(0.86);
  expect(nameAlpha(3, true)).toBeCloseTo(0.52);
});
