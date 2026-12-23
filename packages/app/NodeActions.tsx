import { useEffect, useRef, useState } from "react";
import type { SavedQuery } from "./types";
export interface CanvasAction {
  id: string;
  label: string;
  symbol: string;
  disabled?: boolean;
  /** Why the item is unavailable, shown as its tooltip and read with its name. */
  hint?: string;
  run: () => void;
}
/** A hollow action ring leaves the clicked node visible; text and keyboard access mirror pointer actions. */
export function NodeActions({
  x,
  y,
  title,
  actions,
  queries = [],
  onQuery,
  onClose,
  stage = false,
  closeOnLeave = false,
  fromHover,
}: {
  x: number;
  y: number;
  title: string;
  actions: CanvasAction[];
  queries?: SavedQuery[];
  /** Without it the ring has no Saved queries item. */
  onQuery?: (q: SavedQuery) => void;
  onClose: () => void;
  stage?: boolean;
  /** Close once the pointer moves past the ring, not only on a press elsewhere. */
  closeOnLeave?: boolean;
  /** Already under the pointer. Do not steal focus from the current control. */
  fromHover?: { x: number; y: number };
}) {
  const root = useRef<HTMLDivElement>(null),
    [showQueries, setShowQueries] = useState(stage);
  useEffect(() => {
    if (fromHover && !showQueries) return;
    root.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [showQueries, fromHover]);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    // Only the ring segments and query list take pointer events (see style.css),
    // so a press anywhere else, including the square around the ring, closes it.
    const down = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close.current();
    };
    // Escape from anywhere; while focus is inside, the menu's own handler runs first.
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) close.current();
    };
    // Close when the pointer leaves the circle the ring spans, but only once it has been inside:
    // the ring follows its point, which can move away from the pointer when the view re-centres.
    let entered = false;
    const move = (event: PointerEvent) => {
      const box = root.current?.getBoundingClientRect();
      if (!box) return;
      const inside =
        Math.hypot(
          event.clientX - (box.left + box.width / 2),
          event.clientY - (box.top + box.height / 2),
        ) <=
        box.width / 2 + 8;
      if (inside || root.current?.contains(event.target as Node))
        entered = true;
      // Near a corner the dial is clamped inward. Let the pointer travel
      // from its original position to the ring before enforcing its radius.
      else if (
        entered ||
        (fromHover &&
          Math.hypot(event.clientX - fromHover.x, event.clientY - fromHover.y) >
            64)
      )
        close.current();
    };
    const focusIn = (event: FocusEvent) => {
      if (!root.current?.contains(event.target as Node)) close.current();
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("focusin", focusIn);
    document.addEventListener("keydown", key);
    if (closeOnLeave || fromHover)
      document.addEventListener("pointermove", move, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("focusin", focusIn);
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointermove", move, true);
    };
  }, [closeOnLeave, fromHover]);
  const all: CanvasAction[] = onQuery
    ? [
        ...actions,
        {
          id: "queries",
          label: "Saved queries",
          symbol: "⌘",
          disabled: !queries.length,
          run: () => setShowQueries((v) => !v),
        },
      ]
    : actions;
  return (
    <div
      ref={root}
      className={`node-actions ${stage ? "stage-actions" : ""}`}
      data-hover={fromHover ? true : undefined}
      role="menu"
      aria-label={title}
      style={{ left: x, top: y }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
        if (
          [
            "ArrowRight",
            "ArrowLeft",
            "ArrowDown",
            "ArrowUp",
            "Home",
            "End",
          ].includes(e.key)
        ) {
          e.preventDefault();
          const items = [
            ...root.current!.querySelectorAll<HTMLElement>('[role="menuitem"]'),
          ].filter((n) => n.getAttribute("aria-disabled") !== "true");
          let i = items.indexOf(document.activeElement as HTMLElement);
          i =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? items.length - 1
                : (i +
                    (e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1) +
                    items.length) %
                  items.length;
          items[i]?.focus();
        }
      }}
    >
      {!stage && !showQueries && (
        <svg
          width="224"
          height="224"
          viewBox="-112 -112 224 224"
          aria-label="Node action ring"
        >
          <defs>
            <radialGradient id="ring-glass-lens" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="var(--panel)" stopOpacity="0" />
              <stop offset="34%" stopColor="var(--panel)" stopOpacity="0.24" />
              <stop
                offset="46%"
                stopColor="var(--panel)"
                stopOpacity={fromHover ? 0.94 : 0.68}
              />
              <stop
                offset="82%"
                stopColor="var(--panel)"
                stopOpacity={fromHover ? 0.94 : 0.62}
              />
              <stop
                offset="96%"
                stopColor="var(--panel)"
                stopOpacity={fromHover ? 0.8 : 0.26}
              />
              <stop offset="100%" stopColor="var(--panel)" stopOpacity="0" />
            </radialGradient>
          </defs>
          <circle
            className="ring-lens"
            cx="0"
            cy="0"
            r="108"
            fill="url(#ring-glass-lens)"
            aria-hidden="true"
          />
          {all.map((a, i) => {
            const start = (((i / all.length) * 360 - 90) * Math.PI) / 180,
              end = ((((i + 1) / all.length) * 360 - 90) * Math.PI) / 180,
              mid = (start + end) / 2;
            const p = (r: number, t: number) =>
              `${Math.cos(t) * r},${Math.sin(t) * r}`;
            // An arc can't start and end at one point, so a lone action draws two circles, the inner one reversed to cut the hole.
            const d =
              all.length === 1
                ? "M 0,-102 A 102 102 0 0 1 0,102 A 102 102 0 0 1 0,-102 Z M 0,-38 A 38 38 0 0 0 0,38 A 38 38 0 0 0 0,-38 Z"
                : `M ${p(102, start)} A 102 102 0 0 1 ${p(102, end)} L ${p(38, end)} A 38 38 0 0 0 ${p(38, start)} Z`;
            return (
              <g
                key={a.id}
                role="menuitem"
                aria-label={a.hint ? `${a.label}: ${a.hint}` : a.label}
                aria-disabled={!!a.disabled}
                tabIndex={a.disabled ? -1 : 0}
                onClick={() => !a.disabled && a.run()}
                onKeyDown={(e) => {
                  if (["Enter", " "].includes(e.key)) {
                    e.preventDefault();
                    if (!a.disabled) a.run();
                  }
                }}
              >
                <path d={d} />
                {all.length > 1 && (
                  <line
                    className="ring-divider"
                    x1={Math.cos(start) * 44}
                    y1={Math.sin(start) * 44}
                    x2={Math.cos(start) * 96}
                    y2={Math.sin(start) * 96}
                    aria-hidden="true"
                  />
                )}
                <text
                  x={Math.cos(mid) * 73}
                  y={Math.sin(mid) * 73 - 4}
                  className="ring-symbol"
                >
                  {a.symbol}
                </text>
                <text x={Math.cos(mid) * 73} y={Math.sin(mid) * 73 + 12}>
                  {a.label}
                </text>
                <title>{a.hint || a.label}</title>
              </g>
            );
          })}
          <circle
            className="ring-rim"
            cx="0"
            cy="0"
            r="102"
            aria-hidden="true"
          />
          <circle
            className="ring-rim ring-rim-inner"
            cx="0"
            cy="0"
            r="38"
            aria-hidden="true"
          />
        </svg>
      )}
      {showQueries && (
        <div className="context-query-list">
          {stage &&
            actions.map((a) => (
              <button
                key={a.id}
                role="menuitem"
                disabled={a.disabled}
                onClick={a.run}
              >
                <span className="ring-symbol" aria-hidden="true">
                  {a.symbol}
                </span>{" "}
                {a.label}
              </button>
            ))}
          <strong>{stage ? "Global saved queries" : `${title} queries`}</strong>
          {queries.length ? (
            queries.map((q) => (
              <button key={q.id} role="menuitem" onClick={() => onQuery?.(q)}>
                {q.name}
              </button>
            ))
          ) : (
            <p>No saved queries for this context.</p>
          )}
          <button role="menuitem" onClick={onClose}>
            Close menu
          </button>
        </div>
      )}
    </div>
  );
}
