import SegmentedControl from "./uiarc/segmented-control/segmented-control";
import type { ReactNode } from "react";

// Kept apart from ui.tsx so public pages such as /pricing can use it without
// loading the workspace's Kumo components and icons.
/**
 * Mutually exclusive filter buttons. "tabs" underlines the active choice;
 * "pills" fills it. Children render after the options, such as a page action.
 */
export function FilterTabs<T extends string>({
  label,
  value,
  options,
  onChange,
  variant = "tabs",
  className,
  disabled = false,
  children,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, ReactNode])[];
  onChange: (value: T) => void;
  variant?: "tabs" | "pills";
  className?: string;
  disabled?: boolean;
  children?: ReactNode;
}) {
  if (
    !disabled &&
    options.length &&
    options.every(([, label]) => typeof label === "string")
  )
    return (
      <div className={"arc-filter " + (className || "")}>
        <SegmentedControl
          label={label}
          value={value}
          options={options.map(([value, label]) => ({
            value,
            label: label as string,
          }))}
          onValueChange={(v) => onChange(v as T)}
        />
        {children}
      </div>
    );
  return (
    <div
      className={`lux-filter-${variant}${className ? ` ${className}` : ""}`}
      role="group"
      aria-label={label}
    >
      {options.map(([option, text]) => (
        // design-system: native button: the shared filter primitive, re-exported from web/ui.tsx.
        <button
          key={option}
          type="button"
          disabled={disabled}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
        >
          {text}
        </button>
      ))}
      {children}
    </div>
  );
}
