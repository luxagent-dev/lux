import {
  forwardRef,
  useRef,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type TextareaHTMLAttributes,
} from "react";
import { Field } from "@cloudflare/kumo/primitives/field";
import { CloseIcon, SearchIcon } from "../icons.tsx";
import { ControlTooltip } from "../ui.tsx";
import { Button } from "./button.tsx";

// Adapted from Arc (web/arc/LICENSE): one border, which darkens on focus, and
// a box that never changes size.
type Text = { label?: ReactNode; onValueChange?: (value: string) => void };

export const Input = forwardRef<
  HTMLInputElement,
  Text & InputHTMLAttributes<HTMLInputElement> & { busy?: boolean }
>(function Input({ label, onValueChange, className, busy, ...props }, ref) {
  const control = {
    ...props,
    // A pending save locks edits but keeps focus for an Enter retry.
    ...(busy ? { readOnly: true, "aria-busy": true } : {}),
    className: className ? `arc-input ${className}` : "arc-input",
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      props.onChange?.(event);
      onValueChange?.(event.currentTarget.value);
    },
  };
  return label ? (
    <Field.Root className="arc-field">
      <Field.Label className="arc-label">{label}</Field.Label>
      <Field.Control {...control} ref={ref} />
    </Field.Root>
  ) : (
    // design-system: native input: this is the Arc input itself.
    <input {...control} ref={ref} />
  );
});

export function InputArea({
  label,
  onValueChange,
  ...props
}: Text & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <Field.Root className="arc-field">
      <Field.Label className="arc-label">{label}</Field.Label>
      <Field.Control
        render={
          <textarea
            {...props}
            className="arc-input arc-textarea"
            onChange={(event) => onValueChange?.(event.currentTarget.value)}
          />
        }
      />
    </Field.Root>
  );
}

/** A search box. Its clear button has its own room, so the text never moves. */
export function SearchField({
  label,
  value,
  onValueChange,
  placeholder,
  maxLength,
  className,
  inputRef,
  onKeyDown,
}: {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  maxLength?: number;
  className?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const own = useRef<HTMLInputElement>(null);
  const input = inputRef ?? own;
  return (
    <div className={className ? `arc-search ${className}` : "arc-search"}>
      <SearchIcon />
      {/* design-system: native input: the Arc search field draws its own frame. */}
      <input
        ref={input}
        type="search"
        aria-label={label}
        placeholder={placeholder}
        maxLength={maxLength}
        value={value}
        onChange={(event) => onValueChange(event.currentTarget.value)}
        onKeyDown={onKeyDown}
      />
      {value ? (
        <ControlTooltip label="Clear search" portal placement="below">
          <Button
            variant="ghost"
            shape="square"
            size="sm"
            icon={<CloseIcon size={14} />}
            aria-label="Clear search"
            onClick={() => {
              onValueChange("");
              input.current?.focus();
            }}
          />
        </ControlTooltip>
      ) : null}
    </div>
  );
}
