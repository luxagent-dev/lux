import {
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Button } from "./arc/button.tsx";
import { CloseButton, DialogFrame } from "./dialog/dialog.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./uiarc/popover/popover";

type Choice = {
  title: string;
  description: string;
  action: string;
  destructive?: boolean;
  details?: ReactNode;
  pending?: boolean;
};
export interface Confirmation extends Choice {
  resolve: (confirmed: boolean) => void;
}

export function ConfirmDialog({
  confirmation,
  close,
  busy,
}: {
  confirmation: Choice;
  close: (confirmed: boolean) => void;
  busy?: boolean;
}) {
  const settled = useRef(false);
  function finish(accepted: boolean) {
    if (busy || settled.current || (accepted && confirmation.pending)) return;
    settled.current = true;
    close(accepted);
  }
  return (
    <Dialog.Root
      open
      role="alertdialog"
      onOpenChange={(open) => {
        if (!open) finish(false);
      }}
    >
      <DialogFrame
        id="confirm-dialog"
        title={confirmation.title}
        description={confirmation.description}
        closeDisabled={busy}
        onClose={() => finish(false)}
        footer={
          <>
            <Button disabled={busy} onClick={() => finish(false)}>
              Cancel
            </Button>
            <Button
              variant={confirmation.destructive ? "danger" : "primary"}
              disabled={busy}
              loading={confirmation.pending}
              aria-label={
                confirmation.pending ? confirmation.action : undefined
              }
              onClick={() => finish(true)}
            >
              {confirmation.action}
            </Button>
          </>
        }
      >
        {confirmation.details}
      </DialogFrame>
    </Dialog.Root>
  );
}

// Keep the decision with its trigger. Removing a row or changing the target
// invalidates an open prompt. The caller owns the pending and error states.
export function ConfirmAction({
  children,
  onConfirm,
  ...choice
}: Choice & {
  children: (ask: () => void) => ReactNode;
  onConfirm: () => void;
}) {
  const [target, setTarget] = useState<string>();
  const identity = JSON.stringify([
    choice.title,
    choice.description,
    choice.action,
  ]);
  return (
    <>
      {children(() => setTarget(identity))}
      {target === identity && (
        <ConfirmDialog
          confirmation={choice}
          close={(accepted) => {
            setTarget(undefined);
            if (accepted) onConfirm();
          }}
        />
      )}
    </>
  );
}

export function ConfirmPopover({
  children,
  title,
  description,
  action,
  open,
  onOpenChange,
  busy,
  disabled,
  confirm,
  context,
}: Choice & {
  children: ReactElement;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  busy: boolean;
  disabled?: boolean;
  confirm: () => void;
  context?: ReactNode;
}) {
  const id = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Popover
      modal
      open={open}
      onOpenChange={(value) => {
        if (!busy) onOpenChange(value);
      }}
    >
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        className="confirm-popover"
        align="end"
        side="top"
        aria-labelledby={id}
        aria-describedby={id + "-description"}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <header>
          <h2 id={id}>{title}</h2>
          <CloseButton
            aria-label="Close"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          />
        </header>
        <p id={id + "-description"}>{description}</p>
        {context}
        <footer>
          <Button
            ref={cancel}
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={disabled}
            onClick={confirm}
          >
            {action}
          </Button>
        </footer>
      </PopoverContent>
    </Popover>
  );
}
