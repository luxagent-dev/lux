import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { HistoryIcon } from "./icons.tsx";

// Loading contract:
// - Render everything already known (navigation, titles, labels, actions).
// - Hold space only for unknown values, at their final size, so nothing moves.
// - .pending waits 150ms before it shows, so fast loads never flash. One that
//   takes over from placeholders on screen shows at once, so nothing blinks.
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

// Set while React puts something else in the place of visible placeholders.
let replacing = false;
export function handOver() {
  replacing = true;
  queueMicrotask(() => (replacing = false));
}

/**
 * For the end of the starting frame, where the wait is counted on the root.
 * React may not have taken over the server's placeholders by then: they stay as
 * they are, or go without a word to those that replace them.
 */
export function keepServerPlaceholders() {
  const root = getComputedStyle(document.documentElement);
  if (!Number(root.getPropertyValue("--waited"))) return;
  for (const element of document.querySelectorAll<HTMLElement>(
    ".starting .pending",
  ))
    element.style.animation = "none";
  handOver();
}

/** Lets the placeholders that replace this element show without a wait. */
export function useHandover(element: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const { current } = element;
    // Still in the page when this runs, before the layout of what follows it.
    return () => {
      if (current && isShown(current)) handOver();
    };
  }, [element]);
}

const isShown = (element: HTMLElement) =>
  element.getClientRects().length > 0 &&
  getComputedStyle(element).opacity !== "0";

/** Wraps placeholders. Announces the wait once and delays their appearance. */
export function Pending({
  label,
  className,
  inline = false,
  children,
}: {
  /** Left out where another part of the same page announces the wait. */
  label?: string;
  className?: string;
  /** Use inside phrasing content, such as a button. */
  inline?: boolean;
  children: ReactNode;
}) {
  const Element = inline ? "span" : "div";
  const element = useRef<HTMLDivElement & HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (replacing) element.current!.style.animation = "none";
  }, []);
  useHandover(element);
  return (
    <Element
      ref={element}
      className={className ? `pending ${className}` : "pending"}
      {...(label
        ? { role: "status", "aria-label": label, "aria-busy": true }
        : undefined)}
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
  children?: ReactNode;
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
