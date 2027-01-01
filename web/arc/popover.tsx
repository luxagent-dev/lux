import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Popover as Base } from "@cloudflare/kumo/primitives/popover";
import { CloseButton } from "../dialog/dialog.tsx";
import { containTabFocus, ControlTooltip, lastInputWasKey } from "../ui.tsx";

const OPEN_DELAY = 250;
const CLOSE_DELAY = 200;

/** A popover with a preview: whether all of it shows, and how to change that. */
const Preview = createContext<{
  open: boolean;
  full: boolean;
  /** It was a preview before it showed everything. */
  grown: boolean;
  setPreview: (open: boolean) => void;
  trigger: RefObject<HTMLButtonElement | null>;
  panel: HTMLDivElement | null;
  setPanel: (panel: HTMLDivElement | null) => void;
} | null>(null);

// The menu's panel (web/arc/menu.tsx) for fields. On a phone it is a sheet at
// the bottom of the screen.
function Root({
  preview = false,
  ...props
}: ComponentProps<typeof Base.Root> & {
  /** Show what is in it, except Popover.More, on hover and keyboard focus. */
  preview?: boolean;
}) {
  return preview ? (
    <PreviewRoot {...props} />
  ) : (
    <Base.Root modal="trap-focus" {...props} />
  );
}

// A preview never takes the focus. A press makes it the full window, in place.
function PreviewRoot({ children }: ComponentProps<typeof Base.Root>) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [grown, setGrown] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open || !full || !panel) return;
    const button = trigger.current;
    const close = lastInputWasKey
      ? panel.querySelector<HTMLElement>(".dialog-close")
      : null;
    (close ?? panel).focus({ preventScroll: true });
    return () => {
      // A press on another control keeps the focus there.
      const active = document.activeElement;
      if (!active || active === document.body || panel.contains(active))
        button?.focus({ preventScroll: true });
    };
  }, [open, full, panel]);
  const context = useMemo(
    () => ({
      open,
      full,
      grown,
      trigger,
      panel,
      setPanel,
      setPreview: (next: boolean) => {
        setFull(false);
        setGrown(false);
        setOpen(next);
      },
    }),
    [open, full, grown, panel],
  );
  return (
    <Preview.Provider value={context}>
      <Base.Root
        open={open}
        onOpenChange={(next, details) => {
          if (details.reason === "trigger-press" && !(open && full)) {
            // The first press on an open preview would close it.
            if (!next) details.cancel();
            setGrown(open);
            setFull(true);
            setOpen(true);
          } else if (details.reason === "trigger-hover" && open && full) {
            details.cancel();
          } else {
            // What is on screen stays as it is while it fades out.
            if (next) {
              setFull(false);
              setGrown(false);
            }
            setOpen(next);
          }
        }}
      >
        {children}
      </Base.Root>
    </Preview.Provider>
  );
}

function Trigger(props: ComponentProps<typeof Base.Trigger>) {
  const preview = useContext(Preview);
  return preview ? (
    <PreviewTrigger {...props} preview={preview} />
  ) : (
    <Base.Trigger {...props} />
  );
}

function PreviewTrigger({
  preview: { open, full, setPreview, trigger, panel },
  ...props
}: ComponentProps<typeof Base.Trigger> & {
  preview: NonNullable<ComponentProps<typeof Preview.Provider>["value"]>;
}) {
  const waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(waiting.current), []);
  const showsPreview = open && !full;
  return (
    <Base.Trigger
      {...props}
      ref={trigger}
      openOnHover
      delay={OPEN_DELAY}
      closeDelay={CLOSE_DELAY}
      aria-expanded={open && full}
      aria-describedby={showsPreview ? panel?.id : undefined}
      onFocus={(event) => {
        // The focus also comes back here when the window closes.
        const from = event.relatedTarget;
        if (!lastInputWasKey || open || panel?.contains(from)) return;
        waiting.current = setTimeout(() => setPreview(true), OPEN_DELAY);
      }}
      onClick={() => clearTimeout(waiting.current)}
      onBlur={() => {
        clearTimeout(waiting.current);
        if (showsPreview) setPreview(false);
      }}
    />
  );
}

function Content({
  label,
  title,
  wide = false,
  children,
}: {
  label: string;
  /** Shown as its heading, with the small X of every window. */
  title?: string;
  wide?: boolean;
  children: ReactNode;
}) {
  const preview = useContext(Preview);
  const onlyPreview = !!preview && !preview.full;
  return (
    <Base.Portal>
      <Base.Positioner
        positionMethod="fixed"
        className={
          preview
            ? "arc-positioner arc-popover-beside"
            : "arc-positioner arc-popover-positioner"
        }
        align="start"
        side={preview ? "right" : "bottom"}
        sideOffset={preview ? 8 : 4}
        // The library adds 1px on the left. Both sides of a phone are even.
        collisionPadding={
          preview ? { top: 8, right: 9, bottom: 8, left: 8 } : 8
        }
        sticky={!!preview}
        // A panel that grows stays under its row and scrolls. One with a
        // preview goes below what opens it when there is no room beside it.
        collisionAvoidance={{ fallbackAxisSide: preview ? "end" : "none" }}
      >
        <Base.Popup
          ref={preview?.setPanel}
          role={onlyPreview ? "tooltip" : "dialog"}
          aria-label={title ? undefined : label}
          initialFocus={preview ? false : undefined}
          finalFocus={preview ? false : undefined}
          className={
            wide
              ? "arc-menu arc-popover arc-popover-wide"
              : "arc-menu arc-popover"
          }
          onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
            containTabFocus(event);
          }}
        >
          {title ? (
            <div className="arc-popover-heading">
              <Base.Title>{title}</Base.Title>
              {onlyPreview ? null : (
                <ControlTooltip label="Close" portal>
                  <Base.Close
                    render={<CloseButton aria-label={`Close ${title}`} />}
                  />
                </ControlTooltip>
              )}
            </div>
          ) : null}
          {children}
        </Base.Popup>
      </Base.Positioner>
    </Base.Portal>
  );
}

/** What a preview leaves out. Put it last, so nothing above it moves. */
function More({ children }: { children: ReactNode }) {
  const preview = useContext(Preview);
  if (preview && !preview.full) return null;
  return (
    <div className="arc-popover-more" data-grown={preview?.grown || undefined}>
      <div>{children}</div>
    </div>
  );
}

export const Popover = Object.assign(Root, { Trigger, Content, More });
