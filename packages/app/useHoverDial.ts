import { useEffect, useRef, type PointerEvent } from "react";

// Canvas hit testing can report a new node even while the camera moves
// under a stationary pointer. Only an unpressed pointer can arm a dial.
export function useHoverDial<T>(enabled: boolean, open: (target: T) => void) {
  const armed = useRef(false);
  const hit = useRef<T | null>(null);
  const outside = useRef(false);
  const pointer = useRef({ x: 0, y: 0 });
  const pending = useRef<{ target: T; timer: number } | undefined>(undefined);
  const latest = useRef(open);
  latest.current = open;
  function cancel() {
    if (pending.current) window.clearTimeout(pending.current.timer);
    pending.current = undefined;
  }
  function stop() {
    armed.current = false;
    cancel();
  }
  useEffect(() => {
    if (!enabled) stop();
    window.addEventListener("blur", stop);
    return () => {
      stop();
      window.removeEventListener("blur", stop);
    };
  }, [enabled]);

  function hover(target: T | null) {
    hit.current = target;
    if (target === pending.current?.target) return;
    cancel();
    if (!enabled || !armed.current || target === null) return;
    pending.current = {
      target,
      timer: window.setTimeout(() => {
        stop();
        latest.current(target);
      }, 500),
    };
  }
  return {
    hover,
    stop,
    pending: () => !!pending.current,
    pointer: () => pointer.current,
    events: {
      onPointerMoveCapture(e: PointerEvent) {
        if (e.buttons || e.pointerType === "touch") stop();
        else if (enabled) {
          pointer.current = { x: e.clientX, y: e.clientY };
          armed.current = true;
          // ForceGraph only reports changes of hit, even across a canvas exit.
          // A different hit on the next frame cancels this timer as usual.
          if (outside.current) hover(hit.current);
          outside.current = false;
        }
      },
      onPointerDownCapture: stop,
      onPointerLeave() {
        outside.current = true;
        stop();
      },
      onPointerCancelCapture: stop,
      onWheelCapture: stop,
    },
  };
}
