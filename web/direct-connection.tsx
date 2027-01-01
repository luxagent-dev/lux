import { Button as ArcButton } from "./arc/button.tsx";
import { ServiceLogo } from "./icons.tsx";
import { ConfirmAction } from "./confirmation.tsx";
import { useState, useEffect } from "react";
import Button from "./uiarc/button/button";
import { DropdownMenu } from "./uiarc/dropdown-menu/dropdown-menu";
import { MoreIcon } from "./icons";
import { workspaceApi } from "./workspace-api";
export function Handoff({
  label,
  service,
  path,
  refresh,
  disabled = false,
}: {
  label: string;
  service: string;
  path: string;
  refresh: () => void;
  disabled?: boolean;
}) {
  const github = service === "GitHub";
  const Action = github ? ArcButton : Button;
  const [waiting, set] = useState(false);
  const [error, show] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const resume = () => {
      // An early return to the tab can precede approval. Success unmounts this handoff.
      void Promise.resolve(refresh()).then(
        () => show(false),
        () => show(true),
      );
    };
    window.addEventListener("focus", resume);
    return () => window.removeEventListener("focus", resume);
  }, [waiting, refresh]);
  return (
    <>
      <Action
        icon={github ? <ServiceLogo service="github" /> : undefined}
        type="button"
        size={github ? "md" : "sm"}
        variant={github ? "primary" : "secondary"}
        aria-label={github ? label : label + " " + service}
        disabled={disabled}
        onClick={(e) => {
          e.currentTarget.focus({ preventScroll: true });
          show(false);
          set(true);
          window.open(workspaceApi(path), "_blank", "noopener,noreferrer");
        }}
      >
        {label}
      </Action>
      {error && (
        <p role="alert">
          Couldn’t refresh {service}. Reload to check the connection.
        </p>
      )}
    </>
  );
}
export function Options({
  service,
  disconnect,
  busy,
}: {
  service: string;
  disconnect: () => void;
  busy: boolean;
}) {
  return (
    <span className="provider-more">
      <ConfirmAction
        destructive
        title={`Disconnect ${service}?`}
        description={`This workspace will lose its connection to ${service}.`}
        action="Disconnect"
        onConfirm={disconnect}
      >
        {(ask) => (
          <DropdownMenu
            icon={<MoreIcon />}
            label={service + " options"}
            items={[
              {
                label: "Disconnect " + service,
                disabled: busy,
                destructive: true,
                onSelect: ask,
              },
            ]}
          />
        )}
      </ConfirmAction>
    </span>
  );
}
