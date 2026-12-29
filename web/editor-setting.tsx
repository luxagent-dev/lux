import { useRef, type ReactNode } from "react";
import { NextIcon } from "./icons.tsx";
import { Popover } from "./arc/popover.tsx";

/** One setting: its name, its value now, and the fields that change it. */
export function EditorSetting({
  label,
  value,
  changed = false,
  low = false,
  wide = false,
  open,
  setOpen,
  error,
  children,
}: {
  label: string;
  value: string;
  /** Not the value a new agent starts with. */
  changed?: boolean;
  /** Something about the value needs attention. */
  low?: boolean;
  wide?: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  error?: string;
  children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        ref={trigger}
        className="editor-setting"
        aria-label={`${label}: ${value}`}
        data-changed={changed || undefined}
        data-low={low || Boolean(error) || undefined}
      >
        <span>{label}</span>{" "}
        <span className="editor-setting-value" title={value}>
          {value}
        </span>
        <NextIcon size={14} />
      </Popover.Trigger>
      <Popover.Content label={label} wide={wide}>
        <div
          className="editor-setting-fields"
          onKeyDown={(event) => {
            // Enter finishes a one-line field. The form behind isn't sent.
            if (
              event.key === "Enter" &&
              event.target instanceof HTMLInputElement &&
              !["checkbox", "file"].includes(event.target.type)
            ) {
              event.preventDefault();
              setOpen(false);
            }
          }}
        >
          {children}
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </Popover.Content>
    </Popover>
  );
}

/** "None", the one item, or how many there are. */
export const countOf = (items: readonly string[], many: string) =>
  items.length > 1 ? `${items.length} ${many}` : (items[0] ?? "None");

export const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
