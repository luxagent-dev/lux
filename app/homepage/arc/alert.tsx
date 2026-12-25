import type { ReactNode } from "react";
import { InfoIcon, WarningIcon } from "../../../web/icons.tsx";

/** Adapted from Arc (LICENSE in this folder): an icon, what happened, and what to do. */
export function Alert({
  tone,
  id,
  className,
  titleClassName,
  title,
  children,
}: {
  /** A problem is announced at once. Information waits its turn. */
  tone: "danger" | "info";
  id?: string;
  className?: string;
  titleClassName?: string;
  title: string;
  children?: ReactNode;
}) {
  const Icon = tone === "danger" ? WarningIcon : InfoIcon;
  return (
    <div
      id={id}
      className={className}
      role={tone === "danger" ? "alert" : "status"}
    >
      <Icon size={16} />
      <div>
        <p className={titleClassName}>{title}</p>
        {children ? <p>{children}</p> : null}
      </div>
    </div>
  );
}
