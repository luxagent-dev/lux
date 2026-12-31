import { Readout } from "./uiarc/animated-counter/animated-counter";
import Switch from "./uiarc/switch/switch";
import Tooltip from "./uiarc/tooltip/tooltip";
import {
  cloneElement,
  createContext,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useId,
  useSyncExternalStore,
  forwardRef,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
export { FilterTabs } from "./filter-tabs.tsx";
import { date } from "./model.ts";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { sessionEndedUrl } from "../app/auth-redirect";
import { Button } from "@cloudflare/kumo/components/button";
import { Button as ArcButton } from "./arc/button.tsx";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Collapsible as KumoCollapsible } from "@cloudflare/kumo/components/collapsible";
import {
  DownIcon,
  UpDownIcon,
  CloseIcon as XIcon,
  MinusIcon,
  NextIcon,
  PlayIcon,
  PlusIcon,
} from "./icons.tsx";
import { spendMeterFill } from "./spend-meter.ts";

const DisclosureTrigger = forwardRef<
  HTMLButtonElement,
  ComponentProps<typeof KumoCollapsible.DefaultTrigger>
>(function DisclosureTrigger({ children, className }, ref) {
  return (
    <KumoCollapsible.Trigger
      ref={ref}
      className={
        className
          ? `lux-disclosure-trigger ${className}`
          : "lux-disclosure-trigger"
      }
    >
      <span>{children}</span>
      <DownIcon />
    </KumoCollapsible.Trigger>
  );
});

export const Collapsible = {
  ...KumoCollapsible,
  DefaultTrigger: DisclosureTrigger,
};

const inertBackground = new WeakMap<
  Element,
  { count: number; previous: boolean }
>();

const subscribeToClient = () => () => {};
const clientSnapshot = () => true;
const serverSnapshot = () => false;

export function useClientReady() {
  return useSyncExternalStore(
    subscribeToClient,
    clientSnapshot,
    serverSnapshot,
  );
}

/** Whether a CSS media query matches. False during server rendering. */
export function useMediaQuery(query: string) {
  const subscribe = useCallback(
    (change: () => void) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", change);
      return () => list.removeEventListener("change", change);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    serverSnapshot,
  );
}

const SESSION_ENDED_AT = "lux.sessionEndedAt";
const SIGN_IN_LOOP_MS = 60_000;

// Expired -> sign-in, which returns to this page afterwards. If sign-in sent
// the user back less than a minute ago and the session is still rejected,
// stay here and show the link instead of opening sign-in again.
function openSignIn(url: string) {
  try {
    const last = Number(sessionStorage.getItem(SESSION_ENDED_AT));
    if (Date.now() - last < SIGN_IN_LOOP_MS) return false;
    sessionStorage.setItem(SESSION_ENDED_AT, String(Date.now()));
  } catch {
    return false;
  }
  window.location.replace(url);
  return true;
}

export function SessionNotice() {
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [href, setHref] = useState<string>();
  useInertBackground(frame);
  useEffect(() => {
    const { pathname, search, hash } = window.location;
    const url = sessionEndedUrl(pathname + search + hash);
    if (!openSignIn(url)) setHref(url);
  }, []);
  useEffect(() => {
    const focus = requestAnimationFrame(() => {
      frame?.scrollIntoView({ block: "nearest" });
      frame?.querySelector("a")?.focus();
    });
    return () => cancelAnimationFrame(focus);
  }, [frame]);
  if (!href) return null;
  return (
    <Banner
      ref={setFrame}
      id="notice"
      role="alert"
      variant="error"
      className="session-notice"
      description={
        <p className="session-notice-message">
          <a href={href}>Sign in</a>
          <span>to continue.</span>
        </p>
      }
    />
  );
}

/**
 * A native select for compact forms. It keeps the platform picker on touch
 * devices and draws the same up-down icon as Kumo's Select, inset from the edge.
 * `className` styles the outer box, which page rules may size.
 */
export function NativeSelect({
  className,
  ...props
}: ComponentProps<"select">) {
  return (
    <span className={className ? `lux-select ${className}` : "lux-select"}>
      <select {...props} />
      <UpDownIcon />
    </span>
  );
}

export function LocalDate({ value }: { value: string }) {
  const local = useClientReady();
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

// A secondary action that is an icon with a tooltip on desktop and a text
// button on touch screens, which have no hover tooltip.
export function IconLabelButton({
  icon,
  label,
  tooltip = label,
  className,
  "aria-label": ariaLabel,
  disabled,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  tooltip?: string;
  className?: string;
  "aria-label": string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <ControlTooltip label={tooltip}>
      <Button
        variant="ghost"
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={onClick}
        className={
          className ? `icon-label-button ${className}` : "icon-label-button"
        }
      >
        <span className="icon-label-button-icon">{icon}</span>
        <span className="icon-label-button-label">{label}</span>
      </Button>
    </ControlTooltip>
  );
}

export function ControlTooltip(props: Parameters<typeof LegacyTooltip>[0]) {
  return props.onlyWhenClipped || props.portal ? (
    <LegacyTooltip {...props} />
  ) : (
    <Tooltip
      content={props.label}
      descriptionId={props.children.props["data-ui-tooltip"]}
      side={props.placement === "below" ? "bottom" : "top"}
    >
      {props.children}
    </Tooltip>
  );
}
function LegacyTooltip({
  label,
  children,
  portal = false,
  placement = "side",
  onlyWhenClipped = false,
}: {
  label: string;
  children: ReactElement<{
    "data-ui-tooltip"?: string;
    "aria-describedby"?: string;
  }>;
  portal?: boolean;
  onlyWhenClipped?: boolean;
  /** Portal only. "below" keeps the help off the controls beside this one. */
  placement?: "side" | "below";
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
        // Measure the control itself: the wrapper can be wider than its control.
        const control =
          anchor.current.querySelector(
            `[data-ui-tooltip="${CSS.escape(id)}"]`,
          ) || anchor.current;
        if (onlyWhenClipped) {
          const text = control.querySelector("[data-tooltip-label]");
          const clipped =
            text &&
            text.clientWidth > 0 &&
            (text.scrollWidth > text.clientWidth ||
              text.scrollHeight > text.clientHeight);
          element.style.display = clipped ? "block" : "none";
          if (!clipped) return;
        }
        const rect = control.getBoundingClientRect();
        const width = element.offsetWidth;
        const height = element.offsetHeight;
        const fitsRight =
          placement === "side" && rect.right + 8 + width <= innerWidth - 8;
        const left = fitsRight
          ? rect.right + 8
          : placement === "below"
            ? rect.left + (rect.width - width) / 2
            : rect.right - width;
        const top = fitsRight
          ? rect.top + (rect.height - height) / 2
          : rect.bottom + 8;
        element.style.left = `${Math.max(8, Math.min(left, innerWidth - width - 8))}px`;
        element.style.top = `${Math.max(8, Math.min(top, innerHeight - height - 8))}px`;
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
    document.addEventListener("keydown", dismiss);
    if (!portal) {
      window.addEventListener("resize", position);
      window.addEventListener("scroll", position, true);
      return () => {
        window.removeEventListener("resize", position);
        window.removeEventListener("scroll", position, true);
        document.removeEventListener("keydown", dismiss);
      };
    }
    // A fixed tooltip must follow its control through dialog and sidebar
    // animations, scrolling, and resizing. It only runs while visible.
    const observer = onlyWhenClipped
      ? new IntersectionObserver((entries) => {
          // One delivery can include both the initial position and a scroll.
          if (entries.at(-1)?.isIntersecting === false) setDismissed(true);
        })
      : undefined;
    if (anchor.current) observer?.observe(anchor.current);
    let frame = requestAnimationFrame(function follow() {
      position();
      frame = requestAnimationFrame(follow);
    });
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", dismiss);
    };
  }, [visible, label, portal, placement, mounted, id, onlyWhenClipped]);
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
      onPointerEnter={(event) => {
        // A tap is not a hover: it would leave the help open over the menu.
        if (event.pointerType !== "mouse") return;
        setHovered(true);
        setDismissed(false);
      }}
      onPointerLeave={() => setHovered(false)}
      // Pressing the control ends its help, so it never covers a menu it opens.
      onPointerDown={(event) => {
        // Holding a clipped name on touch reveals all of it until release.
        if (onlyWhenClipped && event.pointerType === "touch") {
          setHovered(true);
          setDismissed(false);
        } else setDismissed(true);
      }}
      onPointerUp={(event) => {
        if (onlyWhenClipped && event.pointerType === "touch") setHovered(false);
      }}
      onPointerCancel={() => setHovered(false)}
      onFocus={(event) => {
        // Dialogs focus their first control on open; only keyboard focus shows help.
        const keyboard = event.target.matches(":focus-visible");
        setFocused(keyboard);
        // A press focuses the control too; that focus must not bring help back.
        if (keyboard) setDismissed(false);
      }}
      onBlur={() => setFocused(false)}
    >
      {cloneElement(children, {
        "data-ui-tooltip": id,
        ...(portal && !onlyWhenClipped ? { "aria-describedby": id } : {}),
      })}
      {portal && mounted
        ? createPortal(content, document.fullscreenElement ?? document.body)
        : content}
    </span>
  );
}

// UI copy: name the object, state, or action. Add help for a constraint or consequence.
const badgeVariant = (value: string) => {
  if (
    [
      "completed",
      "confirmed",
      "verified",
      "passed",
      "active",
      "fixed",
    ].includes(value)
  )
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
      "reported",
      "reopened",
    ].includes(value)
  )
    return "warning" as const;
  if (["running", "verifying", "queued", "info"].includes(value))
    return "info" as const;
  return "secondary" as const;
};

export function StatusBadge({
  value,
  label: text,
  className = "",
}: {
  value: string;
  // Replaces the text made from value.
  label?: string;
  className?: string;
}) {
  const label =
    text ?? (value === "suspected" ? "reported" : value).replaceAll("_", " ");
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

let lastInputWasKey = false;
if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (event) => {
      // Leaving the browser with Command and Tab sends only the first key.
      if (!["Alt", "Control", "Meta", "Shift"].includes(event.key))
        lastInputWasKey = true;
    },
    true,
  );
  window.addEventListener("pointerdown", () => (lastInputWasKey = false), true);
}

// For a step that takes the pressed button away. Someone who uses the keyboard
// goes on from the given control. After a tap, the focus stays, so no phone
// keyboard opens. A second Enter must do no harm there: never give it a control
// that removes, closes or sends something.
export function focusAfterKey(control: HTMLElement | null | undefined) {
  if (lastInputWasKey) control?.focus();
}

export function containTabFocus(
  event: KeyboardEvent<HTMLElement> | globalThis.KeyboardEvent,
) {
  if (
    event.key !== "Tab" ||
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey
  )
    return;
  const frame = event.currentTarget as HTMLElement;
  const controls = [
    ...frame.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], [tabindex]",
    ),
  ].filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled") &&
      element.checkVisibility(),
  );
  const edge = event.shiftKey ? controls[0] : controls.at(-1);
  const active = document.activeElement;
  // Before the first Tab, focus is on the window itself.
  const before = event.shiftKey && active === frame;
  if (edge && (active === edge || before)) {
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
  }
}

/** True inside a settings page, where settings surfaces render inline. */
export const InlineId = createContext("");
export const VisibleSidebarProject = createContext("");
export const SettingsPageContext = createContext(false);

/**
 * A settings panel: a dialog on its own, or an inline section on a settings
 * page. The page supplies its own heading.
 */
export function SettingsSurface({
  id,
  title,
  close,
  children,
}: {
  id: string;
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  if (useContext(SettingsPageContext))
    return (
      <div id={id} className="settings-surface">
        {children}
      </div>
    );
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame id={id} title={title} onClose={close} wide>
        {children}
      </DialogFrame>
    </Dialog.Root>
  );
}

type DialogFrameProps = {
  id: string;
  title: string;
  headingIcon?: ReactNode;
  headingAction?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  wide?: boolean;
  closeDisabled?: boolean;
  showCloseLabel?: boolean;
  container?: HTMLElement | null;
};

export function DialogFrame({ wide, container, ...frame }: DialogFrameProps) {
  if (useContext(InlineId) === frame.id)
    return (
      <InlineId.Provider value="">
        <div id={frame.id} className="settings-surface connected-panel">
          {frame.headingAction}
          {frame.description && <p className="hint">{frame.description}</p>}
          {frame.children}
          {frame.footer && (
            <div className="connected-footer">{frame.footer}</div>
          )}
        </div>
      </InlineId.Provider>
    );
  return (
    <Dialog
      size={wide ? "xl" : "lg"}
      className="lux-dialog"
      container={container}
    >
      <OpenDialogFrame {...frame} />
    </Dialog>
  );
}

/** The small X of every window and panel. Name what it closes in aria-label. */
export const CloseButton = forwardRef<
  HTMLButtonElement,
  Omit<ComponentProps<typeof ArcButton>, "ref" | "className" | "children">
>(function CloseButton(props, ref) {
  return (
    <ArcButton
      {...props}
      ref={ref}
      variant="ghost"
      shape="square"
      className="dialog-close"
      icon={<XIcon />}
    />
  );
});

// Some windows stay on the page while they are closed. Kumo draws what is
// inside Dialog only while it is open, so this starts anew on each opening.
function OpenDialogFrame({
  id,
  title,
  headingIcon,
  headingAction,
  description,
  children,
  footer,
  onClose,
  closeDisabled = false,
  showCloseLabel = false,
}: Omit<DialogFrameProps, "wide" | "container">) {
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  // A dialog focuses its first tab stop when it opens. Without a keyboard that
  // is this frame, which hands the focus to the dialog, so a screen reader
  // reads the title and the close button shows no outline or help.
  const [takesFocus, setTakesFocus] = useState(() => !lastInputWasKey);
  useInertBackground(frame);
  useEffect(() => {
    const dialog = frame?.closest<HTMLElement>(".lux-dialog");
    if (!dialog) return;
    const contain = (event: globalThis.KeyboardEvent) => {
      if (event.target === dialog) containTabFocus(event);
    };
    // Only hold focus while a button is busy. At a limit, the browser
    // needs the disabled button's position for the next Tab.
    const pending = new MutationObserver(() => {
      if (!button || button.disabled) return;
      pending.disconnect();
      if (document.activeElement === dialog) button.focus();
    });
    let button: HTMLButtonElement | undefined;
    const holdFocus = (event: FocusEvent) => {
      if (
        !(event.target instanceof HTMLButtonElement) ||
        !event.target.disabled ||
        event.target.getAttribute("aria-busy") !== "true"
      )
        return;
      button = event.target;
      pending.disconnect();
      pending.observe(button, { attributeFilter: ["disabled"] });
      dialog.focus({ preventScroll: true });
    };
    dialog.addEventListener("focusout", holdFocus);
    dialog.addEventListener("keydown", contain);
    return () => {
      pending.disconnect();
      dialog.removeEventListener("focusout", holdFocus);
      dialog.removeEventListener("keydown", contain);
    };
  }, [frame]);
  return (
    <div
      ref={setFrame}
      id={id}
      className="dialog-frame"
      tabIndex={takesFocus ? 0 : undefined}
      onFocus={(event) => {
        setTakesFocus(false);
        if (event.target === event.currentTarget)
          event.currentTarget
            .closest<HTMLElement>(".lux-dialog")
            ?.focus({ preventScroll: true });
      }}
      onKeyDown={containTabFocus}
    >
      <div className="dialog-heading">
        <div>
          <Dialog.Title
            className={headingIcon ? "dialog-title-with-icon" : undefined}
          >
            {headingIcon}
            {title}
          </Dialog.Title>
          {description ? (
            <Dialog.Description>{description}</Dialog.Description>
          ) : null}
        </div>
        {headingAction}
        {showCloseLabel ? (
          <Button
            type="button"
            variant="ghost"
            aria-label={`Close ${title}`}
            disabled={closeDisabled}
            onClick={onClose}
          >
            Close
          </Button>
        ) : (
          <ControlTooltip label="Close" portal>
            <CloseButton
              aria-label={`Close ${title}`}
              disabled={closeDisabled}
              onClick={onClose}
            />
          </ControlTooltip>
        )}
      </div>
      {children ? <div className="dialog-body">{children}</div> : null}
      {footer ? <div className="dialog-footer">{footer}</div> : null}
    </div>
  );
}

export type RunStartPhase = "checking" | "starting" | "review";
export type RunStartProgress = { agentId: string; phase: RunStartPhase };

export function RunButton({
  agentId,
  progress,
  onClick,
  quiet = false,
  compact = false,
  disabled = false,
  children = "Run now",
}: {
  agentId: string;
  progress?: RunStartProgress;
  onClick: () => void;
  quiet?: boolean;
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
      className={compact || quiet ? undefined : "primary-action"}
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

// A settings row that turns one option on or off. The whole row is the
// control, so its label is visible text and the target spans the row.
export function SettingsSwitch({
  label,
  checked,
  onCheckedChange,
  disabled = false,
}: {
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Switch
      className="settings-row arc-switch"
      label={label}
      checked={checked}
      disabled={disabled}
      onCheckedChange={onCheckedChange}
    />
  );
}

// Steps a whole-number value between limits. A value off the step grid moves
// to the nearest grid value in the chosen direction.
export function Stepper({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
  disabled = false,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  const lower = Math.max(min, Math.ceil(value / step) * step - step);
  const higher = Math.min(max, Math.floor(value / step) * step + step);
  const name = label.charAt(0).toLowerCase() + label.slice(1);
  return (
    <span className="stepper" role="group" aria-label={label}>
      <ControlTooltip label={`Decrease ${name}`}>
        <Button
          type="button"
          variant="ghost"
          shape="square"
          icon={<MinusIcon />}
          aria-label={`Decrease ${name}`}
          disabled={disabled || value <= min}
          onClick={() => onChange(lower)}
        />
      </ControlTooltip>
      <output aria-live="polite">{format(value)}</output>
      <ControlTooltip label={`Increase ${name}`}>
        <Button
          type="button"
          variant="ghost"
          shape="square"
          icon={<PlusIcon />}
          aria-label={`Increase ${name}`}
          disabled={disabled || value >= max}
          onClick={() => onChange(higher)}
        />
      </ControlTooltip>
    </span>
  );
}

// A grouped list of settings rows. A row shows a fact, or opens the place that
// changes it when it has an action.
export function SettingsList({
  label,
  children,
}: {
  label?: string;
  children: ReactNode;
}) {
  return (
    <div className="settings-list" role="group" aria-label={label}>
      {children}
    </div>
  );
}

export function SettingsRow({
  returnKey,
  label,
  value,
  onClick,
  icon,
  tone,
  disabled,
  className,
}: {
  label: ReactNode;
  value?: ReactNode;
  returnKey?: string;
  onClick?: () => void;
  icon?: ReactNode;
  tone?: "danger";
  disabled?: boolean;
  className?: string;
}) {
  const classes = [
    "settings-row",
    onClick ? "settings-row-action" : "",
    icon ? "settings-row-command" : "",
    tone ? `settings-row-${tone}` : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  const content = (
    <>
      {icon ? <span className="settings-row-icon">{icon}</span> : null}
      <span className="settings-row-label">{label}</span>
      {value !== undefined ? (
        <span className="settings-row-value">{value}</span>
      ) : null}
      {onClick && !icon ? (
        <span className="settings-row-chevron">
          <NextIcon />
        </span>
      ) : null}
    </>
  );
  return onClick ? (
    <button
      type="button"
      className={classes}
      data-return={returnKey}
      disabled={disabled}
      onClick={onClick}
    >
      {content}
    </button>
  ) : (
    <div className={classes}>{content}</div>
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

// Spending against a limit, as a colored bar so the share needs no math:
// green below half, amber from half, red from 90%. Plain markup: Base UI's
// meter adds hidden text that the UI policy reads as clipped.
export function SpendMeter({
  label,
  value,
  spent,
  limit,
  className,
}: {
  label: string;
  /** Formatted amounts, such as "$0.17 of $2.00". */
  value: string;
  spent: number;
  limit: number;
  className?: string;
}) {
  const id = useId();
  const { percent, level } = spendMeterFill(spent, limit);
  const [amount, separator, maximum] = value.split(/ (of|\/) /);
  return (
    <div
      className={className ? `spend-meter ${className}` : "spend-meter"}
      role="meter"
      aria-labelledby={id}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(percent)}
      aria-valuetext={value}
      data-spend={level}
    >
      <div className="spend-meter-text">
        <span id={id}>{label}</span>
        <span>
          {amount && maximum ? (
            <>
              <Readout value={spent} text={amount} /> {separator}{" "}
              <Readout value={limit} text={maximum} />
            </>
          ) : (
            value
          )}
        </span>
      </div>
      <div className="spend-meter-track">
        <div
          className="spend-meter-fill"
          style={{ width: `${percent}%` }}
          data-spent={spent > 0 || undefined}
        />
      </div>
    </div>
  );
}

export function SettingRoot({
  children,
  ...props
}: ComponentProps<typeof Dialog.Root>) {
  return useContext(InlineId) ? (
    <>{children}</>
  ) : (
    <Dialog.Root {...props}>{children}</Dialog.Root>
  );
}
