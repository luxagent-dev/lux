import { cloneElement, useId, type ReactElement, type ReactNode } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Loader } from "@cloudflare/kumo/components/loader";
import {
  IconXmarkOutline18 as XIcon,
  IconHalfDottedCirclePlayOutline18 as PlayIcon,
} from "nucleo-ui-essential-outline-18";

export function ControlTooltip({
  label,
  children,
}: {
  label: string;
  children: ReactElement<{ "data-ui-tooltip"?: string }>;
}) {
  const id = useId();
  return (
    <span className="control-tooltip">
      {cloneElement(children, { "data-ui-tooltip": id })}
      <span id={id} role="tooltip">
        {label}
      </span>
    </span>
  );
}

// UI copy: name the object, state, or action. Add help for a constraint or consequence.
const badgeVariant = (value: string) => {
  if (["completed", "confirmed", "passed", "active", "fixed"].includes(value))
    return "success" as const;
  if (["failed", "critical", "high", "open"].includes(value))
    return "error" as const;
  if (
    [
      "warning",
      "medium",
      "blocked",
      "paused",
      "unresolved",
      "suspected",
    ].includes(value)
  )
    return "warning" as const;
  if (["running", "verifying", "queued", "info"].includes(value))
    return "info" as const;
  return "secondary" as const;
};

export function StatusBadge({
  value,
  className = "",
}: {
  value: string;
  className?: string;
}) {
  const label = value.replaceAll("_", " ");
  return (
    <Badge
      className={`badge ${className}`}
      variant={badgeVariant(value)}
      appearance="dot"
    >
      {label.charAt(0).toUpperCase() + label.slice(1)}
    </Badge>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: string;
  action?: ReactNode;
}) {
  return (
    <Empty
      className="empty-card"
      title={title}
      description={children}
      contents={action}
    />
  );
}

export function DialogFrame({
  id,
  title,
  description,
  children,
  footer,
  onClose,
  wide = false,
}: {
  id: string;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  return (
    <Dialog size={wide ? "xl" : "lg"} className="lux-dialog">
      <div id={id} className="dialog-frame">
        <div className="dialog-heading">
          <div>
            <Dialog.Title>{title}</Dialog.Title>
            {description ? (
              <Dialog.Description>{description}</Dialog.Description>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            shape="square"
            icon={<XIcon />}
            aria-label={`Close ${title}`}
            onClick={onClose}
          />
        </div>
        <div className="dialog-body">{children}</div>
        {footer ? <div className="dialog-footer">{footer}</div> : null}
      </div>
    </Dialog>
  );
}

export type RunStartPhase = "checking" | "starting" | "review";
export type RunStartProgress = { agentId: string; phase: RunStartPhase };

export function RunButton({
  agentId,
  progress,
  onClick,
  compact = false,
  children = "Run now",
}: {
  agentId: string;
  progress?: RunStartProgress;
  onClick: () => void;
  compact?: boolean;
  children?: string;
}) {
  const phase = progress?.agentId === agentId ? progress.phase : undefined;
  const pending = phase === "checking" || phase === "starting";
  const label =
    phase === "checking"
      ? "Checking…"
      : phase === "starting"
        ? "Starting…"
        : phase === "review"
          ? "Review checks"
          : children;
  if (compact && !phase)
    return (
      <ControlTooltip label={label}>
        <Button
          variant="secondary"
          shape="square"
          icon={<PlayIcon />}
          disabled={Boolean(progress)}
          aria-label={label}
          title={label}
          onClick={onClick}
        />
      </ControlTooltip>
    );
  return (
    <Button
      className={compact ? undefined : "primary-action"}
      aria-label={label}
      variant="secondary"
      icon={pending ? <Loader /> : <PlayIcon />}
      disabled={Boolean(progress)}
      aria-busy={pending}
      onClick={onClick}
    >
      <span aria-live="polite">{label}</span>
    </Button>
  );
}
