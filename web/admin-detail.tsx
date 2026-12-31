import { createPortal } from "react-dom";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export function exact(time: string | number) {
  const d = new Date(time);
  return (
    <>
      {d.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        fractionalSecondDigits: 3,
        timeZoneName: "short",
      })}{" "}
      local
      <br />
      {d.toISOString().replace("T", " ").replace("Z", " UTC")}
    </>
  );
}

export function Floating({
  anchor,
  children,
  id,
  interactive = false,
  offset,
  onEnter,
  onLeave,
}: {
  anchor: Element | null;
  children: ReactNode;
  id?: string;
  interactive?: boolean;
  offset?: number;
  onEnter?: () => void;
  onLeave?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tip = ref.current;
    if (!tip || !anchor) return;
    const place = () => {
      const r = anchor.getBoundingClientRect(),
        gap = 8;
      const x = r.left + (offset ?? r.width / 2) - tip.offsetWidth / 2;
      const below = r.bottom + gap;
      const bottom =
        innerHeight - (innerWidth < 1024 ? 72 : gap) - tip.offsetHeight;
      const above = r.top - gap - tip.offsetHeight;
      tip.style.left =
        Math.max(gap, Math.min(innerWidth - tip.offsetWidth - gap, x)) + "px";
      tip.style.top =
        Math.max(
          gap,
          Math.min(
            bottom,
            interactive && below <= bottom
              ? below
              : above >= gap
                ? above
                : below,
          ),
        ) + "px";
      tip.style.visibility =
        r.bottom < 0 || r.top > innerHeight ? "hidden" : "visible";
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    observer.observe(tip);
    addEventListener("scroll", place, true);
    addEventListener("resize", place);
    return () => {
      observer.disconnect();
      removeEventListener("scroll", place, true);
      removeEventListener("resize", place);
    };
  }, [anchor, offset, interactive]);
  const content = (
    <div
      ref={ref}
      id={id}
      role={interactive ? "group" : "tooltip"}
      className={"admin-detail" + (interactive ? " admin-interactive" : "")}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      onFocus={onEnter}
      onBlur={onLeave}
    >
      {children}
    </div>
  );
  return interactive ? content : createPortal(content, document.body);
}

export function Detail({
  children,
  info,
  label,
  className,
}: {
  children: ReactNode;
  info: ReactNode;
  label?: string;
  className?: string;
}) {
  const id = useId();
  const ref = useRef<HTMLSpanElement>(null);
  const [open, show] = useState(false);
  const pinned = useRef(false);
  function close() {
    show(false);
    pinned.current = false;
  }
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  function toggle() {
    if (pinned.current) close();
    else {
      pinned.current = true;
      show(true);
    }
  }
  return (
    <>
      <span
        className={"admin-trigger " + (className ?? "")}
        ref={ref}
        role="button"
        tabIndex={0}
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        onPointerEnter={(e) => {
          if (e.pointerType === "mouse") show(true);
        }}
        onPointerLeave={() => {
          if (!pinned.current) close();
        }}
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible")) show(true);
        }}
        onBlur={close}
        onClick={toggle}
        onKeyDown={(e) => {
          if (["Enter", " "].includes(e.key)) {
            e.preventDefault();
            toggle();
          }
        }}
      >
        {children}
      </span>
      {open && (
        <Floating anchor={ref.current} id={id}>
          {info}
        </Floating>
      )}
    </>
  );
}
export function Timestamp({
  at,
  children,
}: {
  at: string;
  children: ReactNode;
}) {
  return (
    <Detail info={exact(at)}>
      <time dateTime={at}>{children}</time>
    </Detail>
  );
}
