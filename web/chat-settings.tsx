"use client";
import { ConfirmAction } from "./confirmation.tsx";
import SegmentedControl from "./uiarc/segmented-control/segmented-control";
import { SearchField } from "./uiarc/search-field/search-field";
import { MoreIcon } from "./icons";
import { Handoff } from "./direct-connection";
import StatusDot from "./uiarc/status-dot/status-dot";
import ArcButton from "./uiarc/button/button";
import { ControlTooltip, SettingRoot } from "./ui";
import { InlineId } from "./ui";
import { useContext as useInline } from "react";
import { detailId } from "./settings-detail";

import { ReadError, useRead } from "./read-error.tsx";
import { workspaceApi } from "./workspace-api.ts";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";

import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import type { AlertRecipient, RequestFn, WebhookStatus } from "./model.ts";
import { LinearConnection } from "./linear.tsx";
import { JiraConnection } from "./jira.tsx";
import { GitHubDeployments } from "./github-deployments.tsx";
import type { Agent, Project } from "../src/domain.ts";
import { focusAfterKey } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import {
  LinkIcon,
  MailIcon,
  NextIcon,
  PreviousIcon,
  ServiceLogo,
} from "./icons.tsx";
import {
  summaryDetail,
  type ConnectionSummary,
  type ReportSummary,
} from "./connection-summary.ts";
import { leaveFor } from "./leave.ts";

type Kind = NonNullable<WebhookStatus["kind"]>;
type ChatKind = "slack" | "discord";
type Choice = "channel" | "me" | "other";
type ServiceId =
  | "slack"
  | "discord"
  | "email"
  | "webhook"
  | "linear"
  | "jira"
  | "deployments";
type ReportedId = "email" | "linear" | "jira" | "deployments";

const serviceNames: Record<ServiceId, string> = {
  slack: "Slack",
  discord: "Discord",
  email: "Email",
  webhook: "Webhook",
  linear: "Linear",
  jira: "Jira",
  deployments: "GitHub",
};
const serviceGroups: { label: string; ids: ServiceId[] }[] = [
  { label: "Bug alerts", ids: ["slack", "discord", "email", "webhook"] },
  { label: "Issue trackers", ids: ["linear", "jira"] },
  { label: "Deployment runs", ids: ["deployments"] },
];
const statusLabels: Partial<Record<ConnectionSummary["state"], string>> = {
  connected: "Connected",
  attention: "Needs attention",
  off: "Not connected",
};

function ServiceMark({ id, size = 16 }: { id: ServiceId; size?: 16 | 20 }) {
  if (id === "email") return <MailIcon size={size} aria-hidden="true" />;
  if (id === "webhook") return <LinkIcon size={size} aria-hidden="true" />;
  return (
    <ServiceLogo service={id === "deployments" ? "github" : id} size={size} />
  );
}

function chatSummary(
  status: WebhookStatus | undefined,
  loaded: boolean,
  loadError: boolean,
): ConnectionSummary {
  if (loadError) return { state: "unavailable" };
  if (!loaded) return { state: "loading" };
  if (!status?.configured) return { state: "off", detail: "Not connected" };
  const detail = status.channelName
    ? `${status.channelName} in ${status.workspaceName}`
    : (status.target ?? "Connected");
  return status.lastError || status.needsReconnect || status.commandsStopped
    ? { state: "attention", detail }
    : { state: "connected", detail };
}

function ChatDestination({
  kind,
  status,
  loaded,
  loadError,
  request,
  refresh,
  notify,
  agentId,
}: {
  kind: ChatKind;
  status?: WebhookStatus;
  loaded: boolean;
  loadError: boolean;
  request: RequestFn;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
  agentId?: string;
}) {
  const name = kind === "slack" ? "Slack" : "Discord";
  const [choice, setChoice] = useState<Choice>("channel");
  const [memberId, setMemberId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setChoice(
      status?.mentionsMe ? "me" : status?.mentionId ? "other" : "channel",
    );
    setMemberId(status?.mentionsMe ? "" : (status?.mentionId ?? ""));
  }, [status?.mentionId, status?.mentionsMe]);
  const act = async (action: () => Promise<void>, onError?: () => void) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
    } catch (cause) {
      onError?.();
      setError(
        cause instanceof Error ? cause.message : `Could not update ${name}.`,
      );
    } finally {
      setBusy(false);
    }
  };
  const connect = () => {
    const params = new URLSearchParams({
      choice: choice === "me" ? "me" : "channel",
    });
    if (agentId) params.set("agentId", agentId);
    leaveFor(
      workspaceApi(`/api/integrations/notifications/${kind}/start?${params}`),
    );
  };
  const notificationChoice =
    loaded && !status?.configured ? (
      <div className="channel-settings">
        <p>New bug alerts</p>
        <SegmentedControl
          label="Notification choice"
          value={choice}
          options={[
            { value: "channel", label: "Post in channel" },
            { value: "me", label: "Mention me" },
          ]}
          onValueChange={(next) => setChoice(next as Choice)}
        />
      </div>
    ) : (
      <Select
        label="Notification choice"
        value={choice}
        disabled={busy}
        onValueChange={(value) => {
          const next = value as Choice;
          if (!status?.configured) return setChoice(next);
          const previous = choice;
          setChoice(next);
          if (next === "other") return;
          void act(
            async () => {
              await request("/api/account/webhook/mention", "PUT", {
                kind,
                mentionId: next === "me" ? "self" : null,
              });
              notify(`${name} notification choice saved.`);
            },
            () => setChoice(previous),
          );
        }}
        items={
          status?.configured
            ? {
                channel: "Post in channel",
                ...(status.canMentionMe ? { me: "Mention me" } : {}),
                other: "Mention another person",
              }
            : { channel: "Post in channel", me: "Mention me" }
        }
      />
    );
  return (
    <div className="connection-panel-body">
      <p>
        {status?.configured
          ? status.channelName
            ? `New bugs post to ${status.channelName} in ${status.workspaceName}.`
            : `New bugs go to ${status.target}.`
          : loadError
            ? "Connection status unavailable."
            : loaded
              ? `Choose a ${name} channel for new bugs.`
              : "Loading connection status…"}
      </p>
      {status?.lastDeliveryStatus ? (
        <p className="hint">Last delivery: {status.lastDeliveryStatus}.</p>
      ) : null}
      {status?.commandsStopped ? (
        <p className="hint">
          {
            {
              unknown: `Reconnect ${name} to use Lux commands in this channel.`,
              left: `The person who connected this channel left this workspace. Reconnect ${name} to use Lux commands here.`,
              billing: `The person who connected this channel has the Billing role, which can't use Lux commands. Reconnect ${name} to use them here.`,
              sso: "Lux commands don't work in this channel because this workspace requires single sign-on.",
            }[status.commandsStopped]
          }
        </p>
      ) : status?.needsReconnect ? (
        <p className="hint">
          {status.oauthManaged ? "Reconnect" : "Connect"} {name} to enable run
          threads and mentions.
        </p>
      ) : null}
      {status?.lastError ? (
        <p className="form-error">{status.lastError}</p>
      ) : null}
      {kind === "slack" &&
      status?.configured &&
      !status.needsReconnect &&
      !status.commandsStopped ? (
        <p>Mention Lux in this channel to run a saved agent.</p>
      ) : null}
      {loaded ? notificationChoice : null}
      {status?.configured && choice === "other" ? (
        <Input
          label={kind === "slack" ? "Slack member ID" : "Discord user ID"}
          value={memberId}
          onValueChange={setMemberId}
          autoComplete="off"
          spellCheck={false}
        />
      ) : null}
      {status?.configured ? (
        <div className="chat-actions">
          <Button disabled={busy || !loaded} onClick={connect}>
            {status.needsReconnect
              ? status.oauthManaged
                ? `Reconnect ${name}`
                : `Connect ${name}`
              : "Choose another channel"}
          </Button>
          {choice === "other" ? (
            <Button
              variant="secondary"
              disabled={busy || !memberId.trim()}
              onClick={() =>
                void act(async () => {
                  await request("/api/account/webhook/mention", "PUT", {
                    kind,
                    mentionId: memberId,
                  });
                  notify(`${name} notification choice saved.`);
                })
              }
            >
              Save person
            </Button>
          ) : null}
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await request(
                  `/api/account/webhook/test?kind=${kind}`,
                  "POST",
                  {},
                );
                notify(`Test message sent to ${name}.`);
              })
            }
          >
            Send test message
          </Button>
          <ConfirmAction
            destructive
            title={`Disconnect ${name}?`}
            description={`Lux will stop sending alerts to this destination.`}
            action="Disconnect"
            onConfirm={() => {
              void act(async () => {
                await request(`/api/account/webhook?kind=${kind}`, "DELETE");
                notify(`${name} disconnected from Lux.`);
              });
            }}
          >
            {(ask) => (
              <Button
                variant="secondary-destructive"
                className="connection-danger"
                disabled={busy}
                type="button"
                onClick={ask}
              >
                {kind === "slack" ? "Stop Lux alerts" : "Disconnect"}
              </Button>
            )}
          </ConfirmAction>
        </div>
      ) : (
        <div className="chat-actions">
          <Button disabled={busy || !loaded} onClick={connect}>
            Connect {name}
          </Button>
        </div>
      )}
      {status?.configurationUrl ? (
        <p className="hint">
          <a href={status.configurationUrl} target="_blank" rel="noreferrer">
            Manage this webhook in Slack
          </a>
          . Stopping Lux alerts does not remove the webhook from Slack.
        </p>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

const recipientStates: Record<AlertRecipient["state"], string> = {
  pending: "Waiting for them to confirm",
  expired: "Link expired",
  confirmed: "Gets bugs",
  unsubscribed: "Unsubscribed",
};

const recipientProjects = ({ projects }: AlertRecipient) =>
  projects?.map(({ name }) => name).join(", ") ?? "All projects";

// Other people who get bugs by email. Lux asks each one to confirm first.
function EmailRecipients({
  recipients,
  request,
  refresh,
  notify,
}: {
  recipients: AlertRecipient[];
  request: RequestFn;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const [address, setAddress] = useState("");
  const addressField = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not update email.",
      );
    } finally {
      setBusy(false);
    }
  };
  // A new link keeps what the first one offered.
  const resend = ({ email, projects }: AlertRecipient) =>
    act(async () => {
      await request("/api/account/webhook/recipients", "POST", {
        email,
        projectIds: projects?.map(({ id }) => id),
      });
      notify(`Confirmation sent to ${email}.`);
    });
  return (
    <div className="email-recipients">
      <h4 id="email-recipients-title">Other people</h4>
      {recipients.length ? (
        <ul aria-labelledby="email-recipients-title">
          {recipients.map((recipient) => (
            <li key={recipient.id}>
              <div className="email-recipient-text">
                <span>{recipient.email}</span>
                <span className="hint">{recipientStates[recipient.state]}</span>
                {recipient.state === "unsubscribed" ? null : (
                  <span className="hint">{recipientProjects(recipient)}</span>
                )}
                {recipient.lastError ? (
                  <span className="form-error">{recipient.lastError}</span>
                ) : null}
              </div>
              <div className="email-recipient-actions">
                {recipient.state === "pending" ||
                recipient.state === "expired" ? (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    aria-label={`Resend link to ${recipient.email}`}
                    onClick={() => void resend(recipient)}
                  >
                    Resend link
                  </Button>
                ) : null}
                {recipient.state === "unsubscribed" ? null : (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    aria-label={`Remove ${recipient.email}`}
                    onClick={() => {
                      // Enter would send an invitation from a filled field.
                      if (!address) focusAfterKey(addressField.current);
                      void act(async () => {
                        await request(
                          `/api/account/webhook/recipients/${recipient.id}`,
                          "DELETE",
                        );
                        notify(`${recipient.email} removed.`);
                      });
                    }}
                  >
                    Remove
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const email = address.trim();
          void act(async () => {
            await request("/api/account/webhook/recipients", "POST", { email });
            setAddress("");
            notify(`Confirmation sent to ${email}.`);
          });
        }}
      >
        <Input
          ref={addressField}
          label="Email address"
          description="They get bugs after they accept by email."
          type="email"
          required
          maxLength={254}
          value={address}
          onValueChange={setAddress}
          autoComplete="off"
          spellCheck={false}
        />
        <div className="chat-actions">
          <Button type="submit" variant="secondary" disabled={busy}>
            Add person
          </Button>
        </div>
      </form>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Hidden when this Lux instance cannot send email. Your own address is always
// the verified sign-in email. Other people must confirm theirs.
function EmailDestination({
  status,
  request,
  refresh,
  notify,
  onSummary,
}: {
  status?: WebhookStatus;
  request: RequestFn;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
  onSummary: ReportSummary;
}) {
  const [email, setEmail] = useState<{
    available: boolean;
    address?: string;
  }>();
  const [recipients, setRecipients] = useState<AlertRecipient[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const loadRecipients = useCallback(async () => {
    const saved = await request<{ recipients: AlertRecipient[] }>(
      "/api/account/webhook/recipients",
    );
    setRecipients(saved.recipients);
  }, [request]);
  const available = email?.available;
  const recipientsError = useRead(
    available ? loadRecipients : undefined,
    "Could not load other people.",
  );
  const loadEmail = useCallback(async () => {
    setEmail(
      await request<{ available: boolean; address?: string }>(
        "/api/account/webhook/email",
      ),
    );
  }, [request]);
  const emailError = useRead(loadEmail);
  const unavailable = !!emailError;
  useEffect(() => {
    if (unavailable) return onSummary({ state: "unavailable" });
    if (!email) return onSummary({ state: "loading" });
    if (!email.available) return onSummary({ state: "hidden" });
    const others =
      recipients?.filter((person) => person.state === "confirmed") ?? [];
    const people = others.length === 1 ? "1 person" : `${others.length} people`;
    if (!status?.configured && !others.length)
      return onSummary({ state: "off", detail: "Not connected" });
    const own = status?.configured ? (status.target ?? "Connected") : "";
    onSummary({
      state:
        status?.lastError || others.some((person) => person.lastError)
          ? "attention"
          : "connected",
      detail: own ? (others.length ? `${own} and ${people}` : own) : people,
    });
  }, [email, recipients, status, onSummary, unavailable]);
  if (emailError) return <ReadError {...emailError} />;
  if (!email?.available) return null;
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not update email.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="connection-panel-body">
      <p>
        {status?.configured
          ? `Sending new bugs to ${status.target}.`
          : email.address
            ? `Get new bugs at ${email.address}.`
            : "Verify your sign-in email to get email alerts."}
      </p>
      {status?.lastDeliveryStatus ? (
        <p className="hint">Last delivery: {status.lastDeliveryStatus}.</p>
      ) : null}
      {status?.lastError ? (
        <p className="form-error">{status.lastError}</p>
      ) : null}
      <div className="chat-actions">
        {status?.configured ? (
          <>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await request(
                    "/api/account/webhook/test?kind=email",
                    "POST",
                    {},
                  );
                  notify("Test email sent.");
                })
              }
            >
              Send test email
            </Button>
            <Button
              variant="secondary-destructive"
              className="connection-danger"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await request("/api/account/webhook?kind=email", "DELETE");
                  notify("Email alerts turned off.");
                })
              }
            >
              Turn off
            </Button>
          </>
        ) : (
          <Button
            disabled={busy || !email.address}
            onClick={() =>
              void act(async () => {
                await request("/api/account/webhook", "PUT", { kind: "email" });
                notify("Email alerts turned on.");
              })
            }
          >
            Turn on email alerts
          </Button>
        )}
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {recipientsError && <ReadError {...recipientsError} />}
      {recipients ? (
        <EmailRecipients
          recipients={recipients}
          request={request}
          refresh={loadRecipients}
          notify={notify}
        />
      ) : null}
    </div>
  );
}

export function ConnectionsDialog({
  manageTrackers = true,
  manageLinear = true,
  restart,
  notice,
  dismissNotice,
  request,
  canManageEmail,
  close,
  notify,
  agentId,
  deploymentAgentId,
  agents,
  projects,
  hosted,
}: {
  request: RequestFn;
  close: () => void;
  notify: (message: string) => void;
  agentId?: string;
  deploymentAgentId?: string;
  restart?: "github" | "linear";
  manageTrackers?: boolean;
  manageLinear?: boolean;
  notice?: ReactNode;
  dismissNotice?: () => void;
  canManageEmail: boolean;
  agents: Agent[];
  projects: Project[];
  hosted: boolean;
}) {
  const inline = useInline(InlineId) === "connections-dialog";
  const param = detailId() as ServiceId;
  const [localService, setActiveService] = useState<ServiceId>(
    restart === "linear"
      ? "linear"
      : (deploymentAgentId || restart === "github") && hosted
        ? "deployments"
        : "slack",
  );
  // On a phone the list and the selected service take turns on screen.
  const activeService = localService;
  const [localDetail, setShowDetail] = useState(
    Boolean(restart || (deploymentAgentId && hosted)),
  );
  const showDetail = localDetail;
  const [reported, setReported] = useState<
    Partial<Record<ReportedId, ConnectionSummary>>
  >({});
  const report = useMemo(() => {
    const reporter =
      (id: ReportedId): ReportSummary =>
      (summary) =>
        setReported((current) => ({ ...current, [id]: summary }));
    return {
      email: reporter("email"),
      linear: reporter("linear"),
      jira: reporter("jira"),
      deployments: reporter("deployments"),
    };
  }, []);
  const [destinations, setDestinations] = useState<WebhookStatus[]>();
  const loaded = destinations !== undefined;
  const statuses = destinations ?? [];
  const [kind, setKind] = useState<Kind>("automation");
  const [target, setTarget] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const next = await request<WebhookStatus[]>("/api/account/webhooks");
      if (!signal?.aborted) setDestinations(next);
    },
    [request],
  );
  // Saving a destination can finish the initial load without a retry.
  const webhookError = useRead(
    loaded ? undefined : refresh,
    "Could not load connection settings.",
  );
  const loadError = !!webhookError;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body =
        kind === "github"
          ? { kind, repository: target, token: secret }
          : kind === "automation"
            ? { kind, url: target, secret }
            : { kind, url: target };
      await request("/api/account/webhook", "PUT", body);
      setTarget("");
      setSecret("");
      await refresh();
      notify("Destination saved.");
    } catch (cause) {
      setSecret("");
      setError(
        cause instanceof Error ? cause.message : "Could not save destination.",
      );
    } finally {
      setBusy(false);
    }
  };
  const selected = statuses.find((status) => status.kind === kind);
  const otherStatuses = statuses.filter(
    (status) => status.kind === "automation" || status.kind === "github",
  );
  const label =
    kind === "github"
      ? "Repository"
      : `${kind === "automation" ? "Webhook" : kind === "slack" ? "Slack" : "Discord"} URL`;
  const summaries: Record<ServiceId, ConnectionSummary> = {
    slack: chatSummary(
      statuses.find((status) => status.kind === "slack"),
      loaded,
      loadError,
    ),
    discord: chatSummary(
      statuses.find((status) => status.kind === "discord"),
      loaded,
      loadError,
    ),
    email: !canManageEmail
      ? { state: "hidden" }
      : reported.email?.state === "off" && !loaded
        ? { state: loadError ? "unavailable" : "loading" }
        : (reported.email ?? { state: "loading" }),
    webhook: loadError
      ? { state: "unavailable" }
      : !loaded
        ? { state: "loading" }
        : otherStatuses.length
          ? {
              state: "connected",
              detail:
                otherStatuses.length === 1
                  ? otherStatuses[0]?.kind === "github"
                    ? "GitHub Actions"
                    : "Your automation"
                  : `${otherStatuses.length} destinations`,
            }
          : { state: "off", detail: "Not connected" },
    linear:
      restart === "linear"
        ? { state: "attention", detail: "Couldn’t connect" }
        : (reported.linear ?? { state: "loading" }),
    jira: reported.jira ?? { state: "loading" },
    deployments:
      restart === "github"
        ? { state: "attention", detail: "Couldn’t connect" }
        : hosted
          ? (reported.deployments ?? { state: "loading" })
          : { state: "hidden" },
  };
  const panels: Record<ServiceId, ReactNode> = {
    slack: null,
    discord: null,
    email: (
      <EmailDestination
        status={statuses.find((status) => status.kind === "email")}
        request={request}
        refresh={refresh}
        notify={notify}
        onSummary={report.email}
      />
    ),
    webhook: null,
    linear: (
      <LinearConnection
        compact={inline}
        manage={manageLinear}
        request={request}
        onSummary={report.linear}
      />
    ),
    jira: (
      <JiraConnection
        compact={inline}
        manage={manageTrackers}
        request={request}
        onSummary={report.jira}
      />
    ),
    deployments: hosted ? (
      <GitHubDeployments
        agentId={deploymentAgentId}
        request={request}
        agents={agents}
        projects={projects}
        notify={notify}
        onSummary={report.deployments}
      />
    ) : null,
  };
  for (const chatKind of ["slack", "discord"] as const)
    panels[chatKind] = (
      <ChatDestination
        kind={chatKind}
        status={statuses.find((status) => status.kind === chatKind)}
        loaded={loaded}
        loadError={loadError}
        request={request}
        refresh={refresh}
        notify={notify}
        agentId={agentId}
      />
    );
  panels.webhook = (
    <div className="connection-panel-body">
      {otherStatuses.map((status) => (
        <p className="hint" key={status.kind}>
          {status.kind === "github" ? "GitHub Actions" : "User automation"}:
          connected to {status.target}.
        </p>
      ))}
      <p className="hint">
        Use a webhook URL you already made, GitHub Actions, or your own
        automation.
      </p>
      <form id="outgoing-webhook-form" onSubmit={(event) => void save(event)}>
        <Select
          label="Destination"
          value={kind}
          onValueChange={(value) => {
            setKind(value as Kind);
            setTarget("");
            setSecret("");
          }}
          items={{
            automation: "User automation",
            github: "GitHub Actions",
            slack: "Slack URL",
            discord: "Discord URL",
          }}
        />
        <Input
          label={label}
          type={kind === "github" ? "text" : "url"}
          required
          maxLength={2048}
          value={target}
          onValueChange={setTarget}
          autoComplete="off"
          spellCheck={false}
          placeholder={
            kind === "github"
              ? "owner/repository"
              : kind === "slack"
                ? "https://hooks.slack.com/services/..."
                : kind === "discord"
                  ? "https://discord.com/api/webhooks/..."
                  : "https://automation.example.com/lux"
          }
        />
        {kind === "automation" || kind === "github" ? (
          <Input
            label={kind === "github" ? "GitHub access token" : "Signing secret"}
            type="password"
            required
            minLength={kind === "github" ? 20 : 16}
            maxLength={512}
            value={secret}
            onValueChange={setSecret}
            autoComplete="off"
          />
        ) : null}
        {selected?.configured ? (
          <p className="hint">Current destination: {selected.target}.</p>
        ) : null}
        <div className="chat-actions">
          <Button type="submit" disabled={busy}>
            Save destination
          </Button>
          {selected?.configured && kind !== "slack" && kind !== "discord" ? (
            <ConfirmAction
              destructive
              title={`Remove this destination?`}
              description={`Lux will stop sending events to ${selected.target || "this destination"}.`}
              action="Remove destination"
              onConfirm={() => {
                void (async () => {
                  setBusy(true);
                  try {
                    await request(
                      `/api/account/webhook?kind=${kind}`,
                      "DELETE",
                    );
                    await refresh();
                    notify("Destination removed.");
                  } catch (cause) {
                    setError(
                      cause instanceof Error
                        ? cause.message
                        : "Could not remove destination.",
                    );
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            >
              {(ask) => (
                <Button
                  variant="secondary-destructive"
                  disabled={busy}
                  type="button"
                  onClick={ask}
                >
                  Remove destination
                </Button>
              )}
            </ConfirmAction>
          ) : null}
        </div>
      </form>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
  const visible = (id: ServiceId) => summaries[id].state !== "hidden";
  const [expanded, expand] = useState<ServiceId | undefined>(() =>
    Object.hasOwn(serviceNames, param) && param !== "linear" && param !== "jira"
      ? param
      : undefined,
  );
  const [filter, filterBy] = useState("");
  const matches = (id: ServiceId) =>
    visible(id) &&
    serviceNames[id].toLowerCase().includes(filter.trim().toLowerCase());
  if (inline)
    return (
      <div id="connections-dialog" className="direct-providers">
        <div className="integration-filter">
          <SearchField
            hideLabel
            label="Search connections"
            value={filter}
            onValueChange={filterBy}
            placeholder="Search connections"
          />
        </div>
        {!serviceGroups.some((g) => g.ids.some(matches)) && (
          <p role="status">No matching connections.</p>
        )}
        {serviceGroups.map((group) => {
          const ids = group.ids.filter(matches);
          if (!ids.length) return null;
          return (
            <section key={group.label} aria-label={group.label}>
              <h2>{group.label}</h2>
              {ids.map((id) => {
                const status = summaries[id],
                  name = serviceNames[id],
                  chat = id === "slack" || id === "discord",
                  tracker = id === "linear" || id === "jira";
                const connected = status.state === "connected",
                  open = expanded === id;
                const direct =
                  chat &&
                  (status.state === "off" || status.state === "attention");
                const action = open
                  ? "Close"
                  : direct
                    ? ""
                    : id === "webhook" && !connected
                      ? "Set up"
                      : "Manage";
                const actionName = action
                  ? action + " " + name
                  : name + " options";
                return (
                  <div
                    key={id}
                    className="provider-item"
                    role="group"
                    aria-label={name}
                  >
                    <div className="provider-name">
                      <ServiceMark id={id} />
                      <div>
                        <strong>{name}</strong>
                        <small>
                          {connected && (
                            <StatusDot
                              size="sm"
                              status="online"
                              showLabel={false}
                              label="Connected"
                              pulse={false}
                            />
                          )}
                          {summaryDetail(status)}
                        </small>
                      </div>
                    </div>
                    {tracker ? (
                      panels[id]
                    ) : (
                      <>
                        {direct && !open && (
                          <Handoff
                            service={name}
                            label={
                              status.state === "off" ? "Connect" : "Reconnect"
                            }
                            path={`/api/integrations/notifications/${id}/start?choice=${statuses.find((item) => item.kind === id)?.mentionsMe ? "me" : "channel"}`}
                            refresh={refresh}
                          />
                        )}
                        {summaryDetail(status) !== "Not available" && (
                          <ControlTooltip label={actionName}>
                            <ArcButton
                              aria-controls={"settings-" + id}
                              type="button"
                              aria-expanded={open}
                              size="sm"
                              variant={direct ? "ghost" : "secondary"}
                              aria-label={actionName}
                              onClick={() => expand(open ? undefined : id)}
                            >
                              {action || <MoreIcon />}
                            </ArcButton>
                          </ControlTooltip>
                        )}
                        <div
                          id={"settings-" + id}
                          className="provider-options"
                          hidden={!open}
                        >
                          {panels[id]}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
              {group.ids.includes("webhook") && webhookError && (
                <div className="connections-error">
                  {webhookError.status === 403 && !canManageEmail ? (
                    <span className="muted">An admin manages bug alerts.</span>
                  ) : (
                    <ReadError {...webhookError} />
                  )}
                </div>
              )}
            </section>
          );
        })}
        {error && <p role="alert">{error}</p>}
      </div>
    );
  return (
    <SettingRoot open onOpenChange={(open) => !open && !busy && close()}>
      <DialogFrame
        id="connections-dialog"
        title="Connections"
        description={
          agentId
            ? "Your agent is ready. Choose where new bugs from your agents go."
            : undefined
        }
        onClose={close}
        wide
      >
        <div
          className={`connections-split${showDetail ? " connections-show-detail" : ""}`}
        >
          <nav className="connections-nav" aria-label="Connections">
            {serviceGroups.map((group) => {
              const ids = group.ids.filter(visible);
              return ids.length ? (
                <div className="connections-group" key={group.label}>
                  <p id={`connections-${group.ids[0]}-group`}>{group.label}</p>
                  <ul aria-labelledby={`connections-${group.ids[0]}-group`}>
                    {ids.map((id) => {
                      const summary = summaries[id];
                      const label = statusLabels[summary.state];
                      return (
                        <li key={id}>
                          {/* design-system: native button: a list row with a mark, status and phone detail line. */}
                          <button
                            type="button"
                            className="connections-item"
                            data-return={id}
                            aria-current={
                              activeService === id ? "true" : undefined
                            }
                            onClick={() => {
                              if (restart) dismissNotice?.();

                              setActiveService(id);
                              setShowDetail(true);
                            }}
                          >
                            <ServiceMark id={id} />
                            <span className="connections-item-text">
                              <span>{serviceNames[id]}</span>
                              <span className="connections-item-detail">
                                {summaryDetail(summary)}
                              </span>
                            </span>
                            {label ? (
                              <span
                                className={`connection-status connection-status-${summary.state}`}
                                role="img"
                                aria-label={label}
                              />
                            ) : null}
                            <NextIcon
                              className="connections-item-chevron"
                              aria-hidden="true"
                            />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {group.ids.includes("webhook") && webhookError && (
                    <div className="connections-error">
                      {webhookError.status === 403 && !canManageEmail ? (
                        <span className="muted">
                          An admin manages bug alerts.
                        </span>
                      ) : (
                        <ReadError {...webhookError} />
                      )}
                    </div>
                  )}
                </div>
              ) : null;
            })}
          </nav>
          <div className="connections-pane">
            <Button
              variant="ghost"
              className="connections-back"
              icon={<PreviousIcon aria-hidden="true" />}
              onClick={() => {
                if (restart) dismissNotice?.();

                setShowDetail(false);
              }}
            >
              All connections
            </Button>
            {(Object.keys(panels) as ServiceId[]).filter(visible).map((id) => (
              <section
                key={id}
                className="connection-panel"
                hidden={activeService !== id}
                aria-labelledby={`connection-${id}-title`}
              >
                <h3 id={`connection-${id}-title`}>
                  <ServiceMark id={id} size={20} />
                  {serviceNames[id]}
                </h3>
                {activeService === id && notice ? notice : panels[id]}
              </section>
            ))}
          </div>
        </div>
      </DialogFrame>
    </SettingRoot>
  );
}
