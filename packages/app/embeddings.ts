import type { Field, Source } from "./types";

export interface EmbeddingColumn {
  table: string;
  column: string;
  dimension: number;
  rows: number | null;
  /** The node label when the table is a mapped node table. */
  label?: string;
}

/** Columns the embedding viewer can show: fixed-size lists of at least eight floats
 * (shorter ones are usually coordinates).
 * The core checks the type again before it reads anything. */
export function embeddingColumns(source: Source): EmbeddingColumn[] {
  return source.tables.flatMap((table) =>
    table.fields.flatMap((field) => {
      const size = embeddingDimension(field);
      if (!size) return [];
      const label = source.mapping?.nodes.find(
        (n) => n.table === table.name,
      )?.label;
      return [
        {
          table: table.name,
          column: field.name,
          dimension: size,
          rows: table.rows,
          label,
        },
      ];
    }),
  );
}

/** The vector length when the field is an embedding column, otherwise 0. */
export function embeddingDimension(field: Field): number {
  const size = Number(/^FixedSizeList\((\d+) x /.exec(field.dataType)?.[1]);
  const float = /^Float(16|32|64)$/.test(field.children[0]?.dataType ?? "");
  return size >= 8 && float ? size : 0;
}

/** Eight categorical hues in fixed order, tuned for luminous clarity and colour-blind separation
 *  on each theme's canvas (jewel-bright on dark obsidian, rich satin on light parchment). */
export const groupPalette = {
  light: [
    "#2474d6",
    "#e05b2b",
    "#139e6d",
    "#d99200",
    "#7254d8",
    "#d94c84",
    "#0c8a96",
    "#c93e3e",
  ],
  dark: [
    "#58c4f6",
    "#f47a8f",
    "#f5ca52",
    "#4ade94",
    "#a292f8",
    "#f49d52",
    "#3fd0c9",
    "#e585d8",
  ],
};

/** Parse a CSS hex colour (`#rgb` or `#rrggbb`) into normalized RGB floats in [0, 1]. */
export function hexToRgb(hex: string): [number, number, number] {
  const raw = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return [
      parseInt(raw[0] + raw[0], 16) / 255,
      parseInt(raw[1] + raw[1], 16) / 255,
      parseInt(raw[2] + raw[2], 16) / 255,
    ];
  }
  if (/^[0-9a-fA-F]{6}$/.test(raw)) {
    return [
      parseInt(raw.slice(0, 2), 16) / 255,
      parseInt(raw.slice(2, 4), 16) / 255,
      parseInt(raw.slice(4, 6), 16) / 255,
    ];
  }
  return [0.5, 0.5, 0.5];
}

/** Adaptive base orb size for the 3D PCA viewer: jewel-like spheres for small tables (24–200 rows),
 *  finer luminous points for dense hypervector clouds (2,000–25,000 rows). */
export function pointScaleForCount(count: number): number {
  const clamped = Math.max(count, 16);
  return Math.max(0.42, Math.min(1.45, Math.pow(75 / clamped, 0.25)));
}

/** Both viewers name at most this many points at once. */
export const MAX_NAMES = 48;
/** How strongly an ordinary point is named, from 0 (not at all) to 0.86, given the zoom over the fitted
 * view: names fade in from 1.45× to 1.85× the fit, and are dimmer while a point is selected. The selection
 * and its neighbours are always named. */
export function nameAlpha(zoomOverFit: number, hasSelection: boolean) {
  const reveal = Math.min(Math.max((zoomOverFit - 1.45) / 0.4, 0), 1);
  return reveal * (hasSelection ? 0.52 : 0.86);
}
