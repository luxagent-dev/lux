import type { ButtonHTMLAttributes } from "react";
import { spinner } from "../account-look.ts";

/**
 * Adapted from Arc (LICENSE in this folder): color answers a hover or a press,
 * and a spinner stands beside the label while it works. It has no look of its
 * own, so every caller passes one from account-look.ts.
 */
export function Button({
  className,
  loading = false,
  disabled,
  type = "button",
  children,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> & {
  className: string;
  loading?: boolean;
}) {
  return (
    <button
      {...props}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={className}
    >
      {loading ? <span className={spinner} aria-hidden="true" /> : null}
      {children}
    </button>
  );
}
