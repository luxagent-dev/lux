import {
  cloneElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useId,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { date } from "./model.ts";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Loader } from "@cloudflare/kumo/components/loader";
import {
  IconXmarkOutline18 as XIcon,
  IconHalfDottedCirclePlayOutline18 as PlayIcon,
} from "nucleo-ui-essential-outline-18";

const inertBackground = new WeakMap<
  Element,
  { count: number; previous: boolean }
>();

const subscribeToDate = () => () => {};
const clientDate = () => true;
const serverDate = () => false;

export function LocalDate({ value }: { value: string }) {
  const local = useSyncExternalStore(subscribeToDate, clientDate, serverDate);
  return (
    <time dateTime={value}>
      {local
        ? date(value)
        : `${new Date(value).toISOString().slice(0, 16).replace("T", " ")} UTC`}
    </time>
  );
}

export function TruncatedText({
  text,
  className,
  children,
}: {
  text: string;
  className: string;
  children: ReactElement<{ children?: ReactNode }>;
}) {
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setDismissed(true);
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, []);
  return (
    <div
      className={`truncated-text ${className}`}
      data-dismissed={dismissed || undefined}
      onMouseEnter={() => setDismissed(false)}
      onFocus={() => setDismissed(false)}
    >
      {cloneElement(children, {
        children: (
          <>
            <span className="truncated-text-label">{text}</span>
            <span className="truncated-text-full" aria-hidden="true">
              {text}
            </span>
          </>
        ),
      })}
    </div>
  );
}

export function ControlTooltip({
  label,
  children,
  portal = false,
}: {
  label: string;
  children: ReactElement<{
    "data-ui-tooltip"?: string;
    "aria-describedby"?: string;
  }>;
  portal?: boolean;
}) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    if (portal) setMounted(true);
  }, [portal]);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const visible = (hovered || focused) && !dismissed;
  useLayoutEffect(() => {
    if (!visible) return;
    const position = () => {
      const element = tooltip.current;
      if (!element) return;
      if (portal && anchor.current) {
        const rect = anchor.current.getBoundingClientRect();
        element.style.left = `${Math.max(8, Math.min(rect.right + 8, innerWidth - element.offsetWidth - 8))}px`;
        element.style.top = `${Math.max(8, Math.min(rect.top + (rect.height - element.offsetHeight) / 2, innerHeight - element.offsetHeight - 8))}px`;
        return;
      }
      Object.assign(element.style, {
        left: "",
        right: "",
        top: "",
        bottom: "",
      });
      const rect = element.getBoundingClientRect();
      const x = Math.max(
        8 - rect.left,
        Math.min(0, window.innerWidth - 8 - rect.right),
      );
      const y = Math.max(
        8 - rect.top,
        Math.min(0, window.innerHeight - 8 - rect.bottom),
      );
      const left = element.offsetLeft + x;
      const top = element.offsetTop + y;
      Object.assign(element.style, {
        left: `${left}px`,
        right: "auto",
        top: `${top}px`,
        bottom: "auto",
      });
    };
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setDismissed(true);
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("keydown", dismiss);
    };
  }, [visible, label, portal, mounted]);
  const content = (
    <span
      ref={tooltip}
      id={id}
      role="tooltip"
      className={portal ? "portal-control-tooltip" : undefined}
      style={portal ? { display: visible ? "block" : "none" } : undefined}
    >
      {label}
    </span>
  );
  return (
    <span
      ref={anchor}
      className="control-tooltip"
      data-dismissed={dismissed || undefined}
      onMouseEnter={() => {
        setHovered(true);
        setDismissed(false);
      }}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => {
        setFocused(true);
        setDismissed(false);
      }}
      onBlur={() => setFocused(false)}
    >
      {cloneElement(children, {
        "data-ui-tooltip": id,
        ...(portal ? { "aria-describedby": id } : {}),
      })}
      {portal && mounted ? createPortal(content, document.body) : content}
    </span>
  );
}

// UI copy: name the object, state, or action. Add help for a constraint or consequence.
const badgeVariant = (value: string) => {
  if (["completed", "confirmed", "passed", "active", "fixed"].includes(value))
    return "success" as const;
  if (["failed", "critical", "high", "open"].includes(value))
    return "error" as const;
  if (
    [
      "warning",
      "medium",
      "blocked",
      "paused",
      "unresolved",
      "suspected",
    ].includes(value)
  )
    return "warning" as const;
  if (["running", "verifying", "queued", "info"].includes(value))
    return "info" as const;
  return "secondary" as const;
};

export function StatusBadge({
  value,
  className = "",
}: {
  value: string;
  className?: string;
}) {
  const label = value.replaceAll("_", " ");
  return (
    <Badge
      className={`badge ${className}`}
      variant={badgeVariant(value)}
      appearance="dot"
    >
      {label.charAt(0).toUpperCase() + label.slice(1)}
    </Badge>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: string;
  action?: ReactNode;
}) {
  return (
    <Empty
      className="empty-card"
      title={title}
      description={children}
      contents={action}
    />
  );
}

export function useInertBackground(frame: HTMLElement | null) {
  useEffect(() => {
    if (!frame) return;
    const siblings: Element[] = [];
    for (
      let parent = frame.parentElement;
      parent;
      parent = parent.parentElement
    )
      siblings.push(...parent.children);
    const background = [
      ...new Set([
        ...siblings,
        ...document.querySelectorAll(
          "[data-base-ui-inert], [data-base-ui-focus-guard]",
        ),
      ]),
    ].filter(
      (element) =>
        !element.contains(frame) &&
        !frame.contains(element) &&
        element.getAttribute("role") !== "presentation",
    );
    for (const element of background) {
      const state = inertBackground.get(element) || {
        count: 0,
        previous: element.hasAttribute("inert"),
      };
      state.count++;
      inertBackground.set(element, state);
      element.setAttribute("inert", "");
    }
    return () => {
      for (const element of background) {
        const state = inertBackground.get(element)!;
        if (--state.count === 0) {
          if (!state.previous) element.removeAttribute("inert");
          inertBackground.delete(element);
        }
      }
    };
  }, [frame]);
}

export function containTabFocus(event: KeyboardEvent<HTMLElement>) {
  if (
    event.key !== "Tab" ||
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey
  )
    return;
  const controls = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], [tabindex]",
    ),
  ].filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled") &&
      element.checkVisibility(),
  );
  const edge = event.shiftKey ? controls[0] : controls.at(-1);
  if (edge && document.activeElement === edge) {
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
  }
}

export function DialogFrame({
  id,
  title,
  description,
  children,
  footer,
  onClose,
  wide = false,
  closeDisabled = false,
  container,
}: {
  id: string;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  wide?: boolean;
  closeDisabled?: boolean;
  container?: HTMLElement | null;
}) {
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  useInertBackground(frame);
  return (
    <Dialog
      size={wide ? "xl" : "lg"}
      className="lux-dialog"
      container={container}
    >
      <div
        ref={setFrame}
        id={id}
        className="dialog-frame"
        onKeyDown={containTabFocus}
      >
        <div className="dialog-heading">
          <div>
            <Dialog.Title>{title}</Dialog.Title>
            {description ? (
              <Dialog.Description>{description}</Dialog.Description>
            ) : null}
          </div>
          <ControlTooltip label="Close" portal>
            <Button
              type="button"
              variant="ghost"
              shape="square"
              icon={<XIcon />}
              aria-label={`Close ${title}`}
              disabled={closeDisabled}
              onClick={onClose}
            />
          </ControlTooltip>
        </div>
        <div className="dialog-body">{children}</div>
        {footer ? <div className="dialog-footer">{footer}</div> : null}
      </div>
    </Dialog>
  );
}

export type RunStartPhase = "checking" | "starting" | "review";
export type RunStartProgress = { agentId: string; phase: RunStartPhase };

export function RunButton({
  agentId,
  progress,
  onClick,
  compact = false,
  disabled = false,
  children = "Run now",
}: {
  agentId: string;
  progress?: RunStartProgress;
  onClick: () => void;
  compact?: boolean;
  disabled?: boolean;
  children?: string;
}) {
  const phase = progress?.agentId === agentId ? progress.phase : undefined;
  const pending = phase === "checking" || phase === "starting";
  const label =
    phase === "checking"
      ? "Checking…"
      : phase === "starting"
        ? "Starting…"
        : phase === "review"
          ? "Review checks"
          : children;
  if (compact && !phase)
    return (
      <ControlTooltip label={label}>
        <Button
          variant="secondary"
          shape="square"
          icon={<PlayIcon />}
          disabled={disabled || Boolean(progress)}
          aria-label={label}
          title={label}
          onClick={onClick}
        />
      </ControlTooltip>
    );
  return (
    <Button
      className={compact ? undefined : "primary-action"}
      aria-label={label}
      variant="secondary"
      icon={pending ? <Loader /> : <PlayIcon />}
      disabled={disabled || Boolean(progress)}
      aria-busy={pending}
      onClick={onClick}
    >
      <span aria-live="polite">{label}</span>
    </Button>
  );
}

// The one disclosure row for the workspace: the label on the left and the
// chevron on the right, the same as "More options" in the agent form. Content
// stays mounted so closed form fields keep their values.
export function Disclosure({
  label,
  className,
  defaultOpen = false,
  children,
}: {
  label: ReactNode;
  className?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <Collapsible.Root
      className={className ? `disclosure ${className}` : "disclosure"}
      defaultOpen={defaultOpen}
    >
      <Collapsible.DefaultTrigger>{label}</Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel keepMounted>
        {children}
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}
