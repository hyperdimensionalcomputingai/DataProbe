import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

const SHOW_DELAY_MS = 120;
const EDGE_MARGIN_PX = 8;

/**
 * Names an icon from its accessible label, shortly after hover or at once on
 * keyboard focus. Text comes from the item's aria-label. The tip is fixed-position, so the
 * scrolling sidebar can't clip it.
 */
export function NavTooltip({
  container,
  enabled,
  placement = "right",
}: {
  container: RefObject<HTMLElement | null>;
  enabled: boolean;
  placement?: "right" | "below-end";
}) {
  const tipRef = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!tip || !el) return;
    const rect = el.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    if (rect.right > window.innerWidth - EDGE_MARGIN_PX) {
      dx = window.innerWidth - EDGE_MARGIN_PX - rect.right;
    } else if (rect.left < EDGE_MARGIN_PX) {
      dx = EDGE_MARGIN_PX - rect.left;
    }
    if (rect.bottom > window.innerHeight - EDGE_MARGIN_PX) {
      dy = window.innerHeight - EDGE_MARGIN_PX - rect.bottom;
    } else if (rect.top < EDGE_MARGIN_PX) {
      dy = EDGE_MARGIN_PX - rect.top;
    }
    if (dx !== 0 || dy !== 0) {
      el.style.left = `${tip.x + dx}px`;
      el.style.top = `${tip.y + dy}px`;
    }
  }, [tip]);
  useEffect(() => {
    const root = container.current;
    setTip(null);
    if (!enabled || !root) return;
    let timer = 0;
    const itemOf = (target: EventTarget | null) =>
      target instanceof Element
        ? target.closest<HTMLElement>(
            ".nav-item[aria-label], .theme-toggle[aria-label]",
          )
        : null;
    const show = (item: HTMLElement) => {
      const rect = item.getBoundingClientRect();
      setTip({
        text: item.getAttribute("aria-label") ?? "",
        x: placement === "right" ? rect.right + 8 : rect.right,
        y: placement === "right" ? rect.top + rect.height / 2 : rect.bottom + 8,
      });
    };
    const hide = () => {
      window.clearTimeout(timer);
      setTip(null);
    };
    const over = (event: PointerEvent) => {
      const item = itemOf(event.target);
      if (!item || item.contains(itemOf(event.relatedTarget))) return;
      hide();
      timer = window.setTimeout(() => show(item), SHOW_DELAY_MS);
    };
    const out = (event: PointerEvent) => {
      const item = itemOf(event.target);
      if (item && !item.contains(event.relatedTarget as Node | null)) hide();
    };
    const focus = (event: FocusEvent) => {
      const item = itemOf(event.target);
      if (item?.matches(":focus-visible")) show(item);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    root.addEventListener("pointerover", over);
    root.addEventListener("pointerout", out);
    root.addEventListener("focusin", focus);
    root.addEventListener("focusout", hide);
    root.addEventListener("pointerdown", hide);
    root.addEventListener("scroll", hide);
    window.addEventListener("keydown", key);
    return () => {
      hide();
      root.removeEventListener("pointerover", over);
      root.removeEventListener("pointerout", out);
      root.removeEventListener("focusin", focus);
      root.removeEventListener("focusout", hide);
      root.removeEventListener("pointerdown", hide);
      root.removeEventListener("scroll", hide);
      window.removeEventListener("keydown", key);
    };
  }, [container, enabled, placement]);
  if (!tip) return null;
  return (
    <div
      ref={tipRef}
      className="nav-tooltip"
      role="tooltip"
      style={{
        left: tip.x,
        top: tip.y,
        transform: placement === "below-end" ? "translateX(-100%)" : undefined,
      }}
    >
      {tip.text}
    </div>
  );
}
