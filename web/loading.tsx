import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { HistoryIcon } from "./icons.tsx";

// Loading contract:
// - Render everything already known (navigation, titles, labels, actions).
// - Hold space only for unknown values, at their final size, so nothing moves.
// - .pending waits 150ms before it shows, so fast loads never flash.
// - After SLOW_AFTER_MS, say so and offer a retry. Never wait silently.
export const SLOW_AFTER_MS = 8000;

type Width = CSSProperties["width"];

/** One line of unknown text, sized to the line box the real text will use. */
export function Placeholder({
  width,
  size = "text",
}: {
  width: Width;
  size?: "text" | "heading" | "title";
}) {
  return (
    <span className={`placeholder-line ${size}`} aria-hidden="true">
      <span style={{ width }} />
    </span>
  );
}

/** A button whose label or state is not known yet. */
export function PlaceholderButton({ width }: { width: Width }) {
  return (
    <span className="placeholder-button" aria-hidden="true">
      <span style={{ width }} />
    </span>
  );
}

/** Wraps placeholders. Announces the wait once and delays their appearance. */
export function Pending({
  label,
  className,
  inline = false,
  children,
}: {
  label: string;
  className?: string;
  /** Use inside phrasing content, such as a button. */
  inline?: boolean;
  children: ReactNode;
}) {
  const Element = inline ? "span" : "div";
  return (
    <Element
      className={className ? `pending ${className}` : "pending"}
      role="status"
      aria-label={label}
      aria-busy="true"
    >
      {children}
    </Element>
  );
}

/** True once a wait that is still active has lasted SLOW_AFTER_MS. */
export function useSlow(active: boolean, after = SLOW_AFTER_MS) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!active) return;
    const timer = window.setTimeout(() => setSlow(true), after);
    return () => window.clearTimeout(timer);
  }, [active, after]);
  return active && slow;
}

export function SlowNotice({ retry }: { retry: () => void }) {
  return (
    <div className="slow-notice" role="status">
      <HistoryIcon />
      <span>This is taking longer than usual.</span>
      <Button variant="ghost" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

/** A wait that shows a slow notice once it outlasts SLOW_AFTER_MS. */
export function Waiting({
  retry,
  children,
}: {
  retry: () => void;
  children: ReactNode;
}) {
  const slow = useSlow(true);
  return (
    <>
      {slow ? <SlowNotice retry={retry} /> : null}
      {children}
    </>
  );
}

/** A status chip whose value is not known yet. */
export function PlaceholderChip({ width = 52 }: { width?: Width }) {
  return (
    <span className="placeholder-chip" aria-hidden="true">
      <span style={{ width }} />
    </span>
  );
}

/** Rows for a list whose length is unknown. Later rows fade out. */
export function PlaceholderRows({
  label,
  widths = ROW_WIDTHS,
}: {
  label: string;
  widths?: readonly (readonly [Width, Width])[];
}) {
  return (
    <Pending label={label} className="placeholder-rows">
      {widths.map(([title, detail], index) => (
        <div key={index} className="placeholder-row">
          <span className="placeholder-dot" aria-hidden="true" />
          <div>
            <Placeholder width={title} />
            <Placeholder width={detail} />
          </div>
          <span className="placeholder-row-end">
            <Placeholder width="100%" />
          </span>
        </div>
      ))}
    </Pending>
  );
}

const ROW_WIDTHS = [
  ["46%", "28%"],
  ["58%", "22%"],
  ["39%", "31%"],
  ["52%", "19%"],
  ["44%", "26%"],
  ["61%", "24%"],
] as const;
