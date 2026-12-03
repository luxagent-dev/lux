"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Select } from "@cloudflare/kumo/components/select";
import type { RequestFn, WebhookStatus } from "./model.ts";
import { LinearConnection } from "./linear.tsx";
import { JiraConnection } from "./jira.tsx";
import { GitHubDeployments } from "./github-deployments.tsx";
import type { Agent, Project } from "../src/domain.ts";
import { DialogFrame, Disclosure } from "./ui.tsx";
import { leaveFor } from "./leave.ts";

type Kind = NonNullable<WebhookStatus["kind"]>;
type ChatKind = "slack" | "discord";
type Choice = "channel" | "me" | "other";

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
    leaveFor(`/api/integrations/notifications/${kind}/start?${params}`);
  };
  return (
    <LayerCard className="chat-destination">
      <div>
        <h3>{name}</h3>
        <p>
          {status?.configured
            ? status.channelName
              ? `${status.workspaceName} · ${status.channelName}`
              : `Connected to ${status.target}.`
            : loadError
              ? "Connection status unavailable."
              : loaded
                ? `Not connected. Choose a ${name} channel for new confirmed bugs.`
                : "Loading connection status..."}
        </p>
        {status?.lastDeliveryStatus ? (
          <p className="hint">Last delivery: {status.lastDeliveryStatus}.</p>
        ) : null}
        {status?.needsReconnect ? (
          <p className="hint">
            {status.oauthManaged ? "Reconnect" : "Connect"} Slack to enable run
            threads and mentions.
          </p>
        ) : null}
        {status?.lastError ? (
          <p className="form-error">{status.lastError}</p>
        ) : null}
      </div>
      {status?.configured ? (
        <Disclosure
          className="connection-controls"
          label={`Manage ${name} alerts`}
        >
          {kind === "slack" && !status.needsReconnect ? (
            <p>Mention Lux in this channel to run a saved agent.</p>
          ) : null}
          <Select
            label="Notification choice"
            value={choice}
            disabled={busy}
            onValueChange={(value) => {
              const next = value as Choice;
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
            items={{
              channel: "Post in channel",
              ...(status.canMentionMe ? { me: "Mention me" } : {}),
              other: "Mention another person",
            }}
          />
          {choice === "other" ? (
            <Input
              label={kind === "slack" ? "Slack member ID" : "Discord user ID"}
              value={memberId}
              onValueChange={setMemberId}
              autoComplete="off"
              spellCheck={false}
            />
          ) : null}
          <div className="chat-actions">
            <Button disabled={busy || !loaded} onClick={connect}>
              {status?.needsReconnect
                ? status.oauthManaged
                  ? "Reconnect Slack"
                  : "Connect Slack"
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
            <Button
              variant="secondary-destructive"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await request(`/api/account/webhook?kind=${kind}`, "DELETE");
                  notify(`${name} disconnected from Lux.`);
                })
              }
            >
              {kind === "slack" ? "Stop Lux alerts" : "Disconnect"}
            </Button>
          </div>
          {status?.configurationUrl ? (
            <p className="hint">
              <a
                href={status.configurationUrl}
                target="_blank"
                rel="noreferrer"
              >
                Manage this webhook in Slack
              </a>
              . Stopping Lux alerts does not remove the webhook from Slack.
            </p>
          ) : null}
        </Disclosure>
      ) : (
        <>
          {loaded ? (
            <Disclosure
              className="connection-controls"
              label="Notification options"
            >
              <Select
                label="Notification choice"
                value={choice}
                onValueChange={(value) => setChoice(value as Choice)}
                items={{ channel: "Post in channel", me: "Mention me" }}
              />
            </Disclosure>
          ) : null}
          <Button disabled={busy || !loaded} onClick={connect}>
            Connect {name}
          </Button>
        </>
      )}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </LayerCard>
  );
}

// Hidden when this Lux instance cannot send email. The address is always the
// verified sign-in email; people cannot type another one.
function EmailDestination({
  status,
  request,
  refresh,
  notify,
}: {
  status?: WebhookStatus;
  request: RequestFn;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const [email, setEmail] = useState<{
    available: boolean;
    address?: string;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void request<{ available: boolean; address?: string }>(
      "/api/account/webhook/email",
    )
      .then(setEmail)
      .catch(() => setEmail({ available: false }));
  }, [request]);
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
    <LayerCard className="chat-destination">
      <div>
        <h3>Email</h3>
        <p>
          {status?.configured
            ? `Sending new confirmed bugs to ${status.target}.`
            : email.address
              ? `Get new confirmed bugs at ${email.address}.`
              : "Verify your sign-in email to get email alerts."}
        </p>
        {status?.lastDeliveryStatus ? (
          <p className="hint">Last delivery: {status.lastDeliveryStatus}.</p>
        ) : null}
        {status?.lastError ? (
          <p className="form-error">{status.lastError}</p>
        ) : null}
      </div>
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
    </LayerCard>
  );
}

export function ConnectionsDialog({
  request,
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
  agents: Agent[];
  projects: Project[];
  hosted: boolean;
}) {
  const deployments = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (deploymentAgentId)
      deployments.current?.scrollIntoView({ block: "start" });
  }, [deploymentAgentId]);
  const [statuses, setStatuses] = useState<WebhookStatus[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [kind, setKind] = useState<Kind>("automation");
  const [target, setTarget] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = useCallback(async () => {
    setStatuses(await request<WebhookStatus[]>("/api/account/webhooks"));
    setLoaded(true);
    setLoadError(false);
  }, [request]);
  useEffect(() => {
    void refresh().catch((cause) => {
      setLoadError(true);
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not load connection settings.",
      );
    });
  }, [refresh]);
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
  return (
    <Dialog.Root open onOpenChange={(open) => !open && !busy && close()}>
      <DialogFrame
        id="connections-dialog"
        title="Connections"
        description={
          agentId
            ? "Your agent is ready. Choose where new confirmed bugs from your agents go."
            : "Manage alerts, issue links, and deployment runs."
        }
        onClose={close}
      >
        <div className="chat-destinations">
          {(["slack", "discord"] as const).map((chatKind) => (
            <ChatDestination
              key={chatKind}
              kind={chatKind}
              status={statuses.find((status) => status.kind === chatKind)}
              loaded={loaded}
              loadError={loadError}
              request={request}
              refresh={refresh}
              notify={notify}
              agentId={agentId}
            />
          ))}
          <EmailDestination
            status={statuses.find((status) => status.kind === "email")}
            request={request}
            refresh={refresh}
            notify={notify}
          />
          <LinearConnection request={request} />
          <JiraConnection request={request} />
          {hosted ? (
            <div ref={deployments}>
              <GitHubDeployments
                agentId={deploymentAgentId}
                request={request}
                agents={agents}
                projects={projects}
                notify={notify}
              />
            </div>
          ) : null}
        </div>
        <Disclosure
          className="chat-advanced"
          label={`Other destinations${otherStatuses.length ? ` · ${otherStatuses.length} connected` : ""}`}
        >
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
          <form
            id="outgoing-webhook-form"
            onSubmit={(event) => void save(event)}
          >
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
                label={
                  kind === "github" ? "GitHub access token" : "Signing secret"
                }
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
              {selected?.configured &&
              kind !== "slack" &&
              kind !== "discord" ? (
                <Button
                  variant="secondary-destructive"
                  disabled={busy}
                  onClick={() =>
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
                    })()
                  }
                >
                  Remove destination
                </Button>
              ) : null}
            </div>
          </form>
        </Disclosure>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}
