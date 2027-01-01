import "./github-connect.css";
import type { ReactNode } from "react";
import { Button } from "./arc/button.tsx";
import { AlertCircleIcon, ServiceLogo } from "./icons.tsx";
import { PlaceholderRows } from "./loading.tsx";
export type ConnectState =
  | "loading"
  | "off"
  | "lost"
  | "refused"
  | "empty"
  | "error";
type Place = "automatic" | "issues" | "first" | "fixes" | "tests" | "settings";

export const purpose: Record<Place, string | undefined> = {
  automatic: "Public repositories only.",
  issues: "Choose a private repository on GitHub.",
  first: "Lux reads the repository you choose and shows you the bugs it finds.",
  fixes: "Draft fixes from Lux will appear here.",
  tests:
    "Lux tests each preview and comments on the pull request with the bugs it finds.",
  settings: undefined,
};

/** Which state a failed GitHub read is in. */
export function failedState(message: string): ConnectState {
  return message.startsWith("Reconnect GitHub")
    ? "lost"
    : message.startsWith("GitHub refused access")
      ? "refused"
      : "error";
}

const access = [
  ["Read", "Code, pull requests, checks and deployments"],
  ["Write", "Branches, draft pull requests and comments"],
  ["Merge", "Only after a person confirms"],
] as const;

function Access() {
  return (
    <section className="connect-access" aria-label="Lux’s access">
      <h3>Lux’s access</h3>
      <dl>
        {access.map(([name, what]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function ConnectFrame({
  title,
  text,
  alert,
  action,
  children,
  aside,
  plain,
}: {
  plain?: boolean;
  title?: string;
  text?: ReactNode;
  alert?: string;
  action?: ReactNode;
  children?: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="connect-room">
      <div
        className={`connect ${plain ? "connect-settings" : "connect-b"}`}
        data-single={aside ? undefined : true}
      >
        <div className="connect-main">
          {title ? <h2>{title}</h2> : null}
          {text ? <p className="connect-text">{text}</p> : null}
          {alert ? (
            <p className="connect-alert" role="alert">
              <AlertCircleIcon size={16} aria-hidden="true" />
              {alert}
            </p>
          ) : null}
          {action ? <div className="connect-action">{action}</div> : null}
          {children}
        </div>
        {aside}
      </div>
    </div>
  );
}

/** Where a page needs GitHub and can't use it. */
export function ConnectGithub({
  place,
  state,
  account,
  lostAccess,
  failed,
  canConnect,
  connect,
  retry,
  children,
  action,
}: {
  action?: ReactNode;
  place: Place;
  state: ConnectState;
  account?: string;
  lostAccess?: string;
  failed?: boolean;
  canConnect: boolean;
  connect?: () => void;
  retry?: () => void;
  children?: ReactNode;
}) {
  if (state === "loading")
    return (
      <div className="connect-loading">
        <PlaceholderRows label="Loading GitHub" />
      </div>
    );
  if (state === "error")
    return (
      <ConnectFrame
        title="Could not load GitHub"
        action={
          <Button type="button" onClick={retry}>
            Try again
          </Button>
        }
      />
    );
  const words = {
    off: ["Connect GitHub", purpose[place], "Choose repositories on GitHub"],
    lost: [
      lostAccess ? "Lux needs more access" : "Reconnect GitHub",
      lostAccess ?? `GitHub no longer accepts the connection to ${account}.`,
      lostAccess ? "Change access on GitHub" : "Reconnect",
    ],
    refused: [
      "Lux needs more access",
      `GitHub refused access to ${account}.`,
      "Change access on GitHub",
    ],
    empty: [
      "No repositories chosen",
      `Lux is connected to ${account}.`,
      "Choose repositories on GitHub",
    ],
  }[state];
  if (!canConnect)
    return (
      <ConnectFrame
        title={state === "off" ? "GitHub isn’t connected" : words[0]}
        text={
          lostAccess ? (
            <>
              {lostAccess} Ask a workspace administrator to change the
              connection.
            </>
          ) : state === "off" ? (
            "Ask a workspace administrator to connect it."
          ) : (
            "Ask a workspace administrator to change the connection."
          )
        }
      >
        {children}
      </ConnectFrame>
    );

  return (
    <ConnectFrame
      title={place === "settings" && state === "off" ? undefined : words[0]}
      text={words[1]}
      alert={failed ? "GitHub didn’t connect. Try again." : undefined}
      action={
        action ?? (
          <Button
            id={place === "first" ? "connect-github" : undefined}
            type="button"
            variant="primary"
            icon={<ServiceLogo service="github" />}
            onClick={connect}
          >
            {words[2]}
          </Button>
        )
      }
      plain={place === "settings"}
      aside={lostAccess ? undefined : <Access />}
    >
      {children}
    </ConnectFrame>
  );
}
