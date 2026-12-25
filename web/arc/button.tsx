import {
  forwardRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { LoadingIcon } from "../icons.tsx";

// Adapted from Arc (web/arc/LICENSE): color answers a hover or a press, the
// box never moves, and a loading button keeps the width of its label.
type Look = {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  /** 32px, or 28px for a control inside a line of text. 44px on touch. */
  size?: "md" | "sm";
  /** An icon alone. Give it an aria-label. */
  shape?: "square";
  icon?: ReactNode;
};

const classes = (
  { variant = "secondary", size = "md", shape }: Look,
  className?: string,
) =>
  `arc-button arc-${variant}${size === "sm" ? " arc-sm" : ""}${shape ? " arc-square" : ""}${className ? ` ${className}` : ""}`;

export const Button = forwardRef<
  HTMLButtonElement,
  Look &
    ButtonHTMLAttributes<HTMLButtonElement> & {
      loading?: boolean;
      /** Classes for a page with its own look, in place of the dashboard's. */
      look?: string;
      spinner?: ReactNode;
    }
>(function Button(
  {
    variant,
    size,
    shape,
    icon,
    loading = false,
    look,
    spinner = <LoadingIcon size={16} className="arc-spinner" />,
    disabled,
    className,
    children,
    type = "button",
    ...props
  },
  ref,
) {
  return (
    // design-system: native button: this is the Arc button itself.
    <button
      {...props}
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={look ?? classes({ variant, size, shape }, className)}
    >
      {loading ? spinner : null}
      {icon}
      {children}
    </button>
  );
});

export const LinkButton = forwardRef<
  HTMLAnchorElement,
  Look & AnchorHTMLAttributes<HTMLAnchorElement>
>(function LinkButton(
  { variant, size, shape, icon, className, children, ...props },
  ref,
) {
  return (
    <a
      {...props}
      ref={ref}
      className={classes({ variant, size, shape }, className)}
    >
      {icon}
      {children}
    </a>
  );
});
