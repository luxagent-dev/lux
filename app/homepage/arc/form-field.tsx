import type { ReactNode } from "react";

/**
 * Adapted from Arc (LICENSE in this folder): a label tied to its control, over a line
 * that is always there for a message, so the form never shifts.
 */
export function FormField({
  id,
  label,
  className,
  labelClassName,
  children,
}: {
  /** The control's id. */
  id: string;
  label: string;
  className?: string;
  labelClassName?: string;
  children: ReactNode;
}) {
  return (
    <div className={className}>
      <label className={labelClassName} htmlFor={id}>
        {label}
      </label>
      {children}
    </div>
  );
}
