import type { ReactNode } from "react";

/** Adapted from Arc (web/arc/LICENSE): what is missing, why, and what to do. */
export function EmptyState({
  icon,
  title,
  children,
  action,
  role,
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  role?: "alert" | "status";
}) {
  return (
    <div className="arc-empty" role={role}>
      <span className="arc-empty-icon">{icon}</span>
      <h2>{title}</h2>
      {children ? <p>{children}</p> : null}
      {action ? <div className="arc-empty-action">{action}</div> : null}
    </div>
  );
}
