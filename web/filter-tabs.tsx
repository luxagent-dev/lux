import SegmentedControl from "./uiarc/segmented-control/segmented-control";
import type { ReactNode } from "react";

// Kept apart from ui.tsx so public pages such as /pricing can use it without
// loading the workspace's Kumo components and icons.
/**
 * Mutually exclusive filter buttons. "tabs" underlines the active choice;
 * "pills" fills it; "segmented" slides a highlight inside one box, for a choice
 * in a form or a toolbar. Each look keeps its own markup, which page styles
 * rely on. Children render after the options, such as a page action.
 */
export function FilterTabs<T extends string>(
  props: {
    label: string;
    value: T;
    onChange: (value: T) => void;
    className?: string;
    children?: ReactNode;
  } & (
    | {
        variant?: "tabs" | "pills";
        options: readonly (readonly [T, ReactNode])[];
        disabled?: boolean;
      }
    | { variant: "segmented"; options: readonly (readonly [T, string])[] }
  ),
) {
  const { label, value, onChange, className, children } = props;
  if (props.variant === "segmented")
    return (
      <div className={className ? `arc-filter ${className}` : "arc-filter"}>
        <SegmentedControl
          label={label}
          value={value}
          options={props.options.map(([value, label]) => ({ value, label }))}
          onValueChange={(next) => onChange(next as T)}
        />
        {children}
      </div>
    );
  const { variant = "tabs", options, disabled = false } = props;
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
