import type { ReactNode } from "react";
import { Field } from "@cloudflare/kumo/primitives/field";
import { Select as Base } from "@cloudflare/kumo/primitives/select";
import { CheckIcon, DownIcon } from "../icons.tsx";

// Adapted from Arc (web/arc/LICENSE) on the select Lux already ships.
export function Select({
  label,
  "aria-label": ariaLabel,
  value,
  items,
  placeholder,
  disabled,
  className,
  icon,
  onValueChange,
}: {
  /** Shown above the control, or beside it where a rule says so. */
  label?: string;
  "aria-label"?: string;
  value: string | null;
  items: Record<string, string>;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  /** Drawn before the value, such as the state's own mark. */
  icon?: ReactNode;
  onValueChange: (value: string | null) => void;
}) {
  const options = Object.entries(items).map(([key, text]) => ({
    value: key,
    label: text,
  }));
  const control = (
    <Base.Root
      value={value}
      items={options}
      disabled={disabled}
      onValueChange={(next) => onValueChange(next)}
    >
      {!label ? null : ariaLabel ? (
        // The fuller name is the control's; this is its short form on screen.
        <span className="arc-label" aria-hidden="true">
          {label}
        </span>
      ) : (
        <Base.Label className="arc-label">{label}</Base.Label>
      )}
      <Base.Trigger
        className={className ? `arc-select ${className}` : "arc-select"}
        aria-label={ariaLabel}
      >
        {icon}
        <Base.Value className="arc-select-value" placeholder={placeholder} />
        <Base.Icon className="arc-select-icon">
          <DownIcon size={12} />
        </Base.Icon>
      </Base.Trigger>
      <Base.Portal>
        <Base.Positioner
          positionMethod="fixed"
          className="arc-positioner"
          sideOffset={6}
          collisionPadding={8}
          align="start"
          alignItemWithTrigger={false}
        >
          <Base.Popup className="arc-menu arc-select-menu">
            <Base.List>
              {options.map((option) => (
                <Base.Item
                  key={option.value}
                  value={option.value}
                  className="arc-item"
                >
                  <Base.ItemText className="arc-item-text">
                    {option.label}
                  </Base.ItemText>
                  <Base.ItemIndicator className="arc-indicator" keepMounted>
                    <CheckIcon size={14} />
                  </Base.ItemIndicator>
                </Base.Item>
              ))}
            </Base.List>
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
  return label ? (
    <Field.Root className="arc-field">{control}</Field.Root>
  ) : (
    control
  );
}
