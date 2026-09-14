import type { ReactNode } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Empty } from "@cloudflare/kumo/components/empty";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { IconXmarkOutline18 as XIcon } from "nucleo-ui-essential-outline-18";

// UI copy: name the object, state, or action. Add help for a constraint or consequence.
const badgeVariant = (value: string) => {
  if (["completed", "confirmed", "passed", "active", "fixed"].includes(value))
    return "success" as const;
  if (["failed", "critical", "high", "open"].includes(value))
    return "error" as const;
  if (["warning", "medium", "blocked", "paused", "unresolved"].includes(value))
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
    <LayerCard className="empty-card">
      <Empty title={title} description={children} contents={action} />
    </LayerCard>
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
