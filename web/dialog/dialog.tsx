import {
  forwardRef,
  useContext,
  useEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import {
  containTabFocus,
  ControlTooltip,
  InlineId,
  lastInputWasKey,
  useInertBackground,
} from "../ui.tsx";
import { Button } from "../arc/button.tsx";
import { CloseIcon } from "../icons.tsx";

/** A window is narrow or wide. Only a narrow one has an icon before its title,
 * and only a wide one has a control beside the close button. */
type DialogLook =
  | { wide?: boolean; headingIcon?: never; headingAction?: never }
  | { wide?: never; headingIcon: ReactNode; headingAction?: never }
  | { wide: true; headingIcon?: never; headingAction: ReactNode };

type DialogFrameProps = DialogLook & {
  id: string;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  closeDisabled?: boolean;
};

/** Every window: its title, its close button, what it shows and its actions. */
export function DialogFrame({ wide, ...frame }: DialogFrameProps) {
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
    <Dialog size={wide ? "xl" : "lg"} className="lux-dialog">
      <OpenDialogFrame {...frame} />
    </Dialog>
  );
}

/** The small X of every window and panel. Name what it closes in aria-label. */
export const CloseButton = forwardRef<
  HTMLButtonElement,
  Pick<ComponentProps<"button">, "disabled" | "onClick"> & {
    "aria-label": string;
  }
>(function CloseButton(props, ref) {
  return (
    <Button
      {...props}
      ref={ref}
      variant="ghost"
      shape="square"
      className="dialog-close"
      icon={<CloseIcon />}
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
}: Omit<DialogFrameProps, "wide">) {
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
        <ControlTooltip label="Close" portal>
          <CloseButton
            aria-label={`Close ${title}`}
            disabled={closeDisabled}
            onClick={onClose}
          />
        </ControlTooltip>
      </div>
      {children ? <div className="dialog-body">{children}</div> : null}
      {footer ? <div className="dialog-footer">{footer}</div> : null}
    </div>
  );
}
