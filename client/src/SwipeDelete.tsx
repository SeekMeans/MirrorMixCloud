import { useEffect, useRef, useState, type ReactNode } from "react";
import { tr } from "./i18n";

/** Told to every row when one slides open, so only one shows its 删除 at a time. */
const OPENED = "mirrormix:swipe-open";
/** How wide each button behind the row is; the row slides as far as its buttons need. */
const BUTTON = 76;
/** Movement before a press counts as a drag, and in which direction. */
const SLOP = 8;

/**
 * A list row that slides left under a finger to show 编辑 and 删除 behind it, as messaging apps do. A vertical drag
 * still scrolls the list (`touch-action: pan-y`); a tap on an open row closes it instead of opening the session.
 */
export function SwipeDelete({ id, onEdit, onDelete, children }: { id: string; onEdit?: () => void; onDelete?: () => void; children: ReactNode }) {
  const WIDTH = BUTTON * ((onEdit ? 1 : 0) + (onDelete ? 1 : 0));
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; base: number; way: "" | "across" | "down"; pointer: number } | null>(null);
  /** The press just ended a drag or closed the row: the click that follows is not a tap on the session. */
  const swallow = useRef(false);
  const open = offset !== 0;

  useEffect(() => {
    const onOpened = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== id) setOffset(0);
    };
    window.addEventListener(OPENED, onOpened);
    return () => window.removeEventListener(OPENED, onOpened);
  }, [id]);

  // A press anywhere else closes an open row.
  useEffect(() => {
    if (!open || dragging) return;
    const onPointer = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOffset(0);
    };
    window.addEventListener("pointerdown", onPointer, true);
    return () => window.removeEventListener("pointerdown", onPointer, true);
  }, [open, dragging]);

  const settle = (to: number) => {
    setOffset(to);
    if (to !== 0) window.dispatchEvent(new CustomEvent(OPENED, { detail: id }));
  };

  return (
    <div ref={wrap} className={`swipe${open ? " is-open" : ""}`}>
      <div className="swipe-actions" aria-hidden={!open}>
        {onEdit && (
          <button
            type="button"
            className="swipe-edit"
            tabIndex={open ? 0 : -1}
            onClick={() => {
              setOffset(0);
              onEdit();
            }}
          >
            {tr("编辑", "Edit")}
          </button>
        )}
        {onDelete && (
          <button
            type="button"
            className="swipe-delete"
            tabIndex={open ? 0 : -1}
            onClick={() => {
              setOffset(0);
              onDelete();
            }}
          >
            {tr("删除", "Delete")}
          </button>
        )}
      </div>
      <div
        className={`swipe-front${dragging ? " is-dragging" : ""}`}
        style={{ transform: offset ? `translateX(${offset}px)` : undefined }}
        onPointerDown={(event) => {
          if (event.pointerType === "mouse" && event.button !== 0) return;
          drag.current = { x: event.clientX, y: event.clientY, base: offset, way: "", pointer: event.pointerId };
        }}
        onPointerMove={(event) => {
          const current = drag.current;
          if (!current || current.pointer !== event.pointerId) return;
          const dx = event.clientX - current.x;
          const dy = event.clientY - current.y;
          if (!current.way) {
            if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
            current.way = Math.abs(dx) > Math.abs(dy) ? "across" : "down";
            if (current.way === "across") {
              event.currentTarget.setPointerCapture(event.pointerId);
              setDragging(true);
            }
          }
          if (current.way !== "across") return;
          // A little give past the button, none to the right.
          setOffset(Math.max(-WIDTH - 24, Math.min(0, current.base + dx)));
        }}
        onPointerUp={(event) => {
          const current = drag.current;
          drag.current = null;
          if (!current || current.pointer !== event.pointerId) return;
          if (current.way === "across") {
            setDragging(false);
            swallow.current = true;
            // Opens past half way, or with a short flick left from closed.
            const dx = event.clientX - current.x;
            settle(offset < -WIDTH / 2 || (current.base === 0 && dx < -WIDTH / 3) ? -WIDTH : 0);
          } else if (!current.way && open) {
            swallow.current = true;
            setOffset(0);
          }
        }}
        onPointerCancel={() => {
          drag.current = null;
          setDragging(false);
          setOffset((value) => (value < -WIDTH / 2 ? -WIDTH : 0));
        }}
        onClickCapture={(event) => {
          if (!swallow.current) return;
          swallow.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </div>
    </div>
  );
}
