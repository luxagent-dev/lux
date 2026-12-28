"use client";

import { useRef, type PointerEvent, type ReactNode } from "react";

/**
 * A list with one grey background that moves to the row under the mouse. Rows
 * have data-glide.
 */
export function Glide({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  const layer = useRef<HTMLSpanElement>(null);
  const hide = () => {
    if (layer.current) layer.current.style.opacity = "0";
  };
  function over(event: PointerEvent<HTMLDivElement>) {
    const box = layer.current;
    if (!box || event.pointerType !== "mouse") return;
    const row = (event.target as Element).closest?.("[data-glide]");
    if (!row) return hide();
    const to = row.getBoundingClientRect();
    const from = event.currentTarget.getBoundingClientRect();
    // It appears in place, and only then moves from row to row.
    if (box.style.opacity !== "1") {
      box.style.transition = "opacity 140ms";
      box.getBoundingClientRect();
    } else box.style.transition = "";
    box.style.width = `${to.width}px`;
    box.style.height = `${to.height}px`;
    box.style.translate = `${to.left - from.left}px ${to.top - from.top}px`;
    box.style.opacity = "1";
  }
  return (
    <div
      className={`relative ${className}`}
      onPointerOver={over}
      onPointerLeave={hide}
      onClick={hide}
    >
      <span
        ref={layer}
        aria-hidden="true"
        style={{ opacity: 0 }}
        className="pointer-events-none absolute left-0 top-0 rounded-[0.5rem] bg-active transition-[translate,width,height,opacity] duration-150 ease-out"
      />
      {children}
    </div>
  );
}
