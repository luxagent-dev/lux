"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Select } from "@cloudflare/kumo/components/select";
import type { RequestFn, WebhookStatus } from "./model.ts";
import { DialogFrame } from "./ui.tsx";

type Kind = NonNullable<WebhookStatus["kind"]>;
type ChatKind = "slack" | "discord";
type Choice = "channel" | "me" | "other";

function ChatDestination({
  kind,
  status,
  request,
  refresh,
  notify,
  agentId,
}: {
  kind: ChatKind;
  status?: WebhookStatus;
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
  return (
    <LayerCard className="chat-destination">
      <div>
        <h3>{name}</h3>
        <p>
          {status?.configured
            ? status.channelName
              ? `${status.workspaceName} · ${status.channelName}`
              : `Connected to ${status.target}.`
            : `Choose a ${name} channel for new confirmed bugs.`}
        </p>
        {status?.lastDeliveryStatus ? (
          <p className="hint">Last bug alert: {status.lastDeliveryStatus}.</p>
        ) : null}
        {status?.lastError ? (
          <p className="form-error">{status.lastError}</p>
        ) : null}
      </div>
      <Select
        label="Notification choice"
        value={choice}
        disabled={busy}
        onValueChange={(value) => {
          const next = value as Choice;
          const previous = choice;
          setChoice(next);
          if (!status?.configured || next === "other") return;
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
          ...(status?.canMentionMe || !status ? { me: "Mention me" } : {}),
          ...(status?.configured ? { other: "Mention another person" } : {}),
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
        <Button
          disabled={busy}
          onClick={() => {
            const params = new URLSearchParams({
              choice: choice === "me" ? "me" : "channel",
            });
            if (agentId) params.set("agentId", agentId);
            window.location.assign(
              `/api/integrations/notifications/${kind}/start?${params}`,
            );
          }}
        >
          {status?.configured ? "Choose another channel" : `Connect ${name}`}
        </Button>
        {status?.configured ? (
          <>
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
          </>
        ) : null}
      </div>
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
    </LayerCard>
  );
}

export function OutgoingWebhookDialog({
  request,
  close,
  notify,
  agentId,
}: {
  request: RequestFn;
  close: () => void;
  notify: (message: string) => void;
  agentId?: string;
}) {
  const [statuses, setStatuses] = useState<WebhookStatus[]>([]);
  const [kind, setKind] = useState<Kind>("automation");
  const [target, setTarget] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = useCallback(async () => {
    setStatuses(await request<WebhookStatus[]>("/api/account/webhooks"));
  }, [request]);
  useEffect(() => {
    void refresh().catch((cause) =>
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not load notification settings.",
      ),
    );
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
  const label =
    kind === "github"
      ? "Repository"
      : `${kind === "automation" ? "Webhook" : kind === "slack" ? "Slack" : "Discord"} URL`;
  return (
    <Dialog.Root open onOpenChange={(open) => !open && !busy && close()}>
      <DialogFrame
        id="outgoing-webhook-dialog"
        title="Bug alerts"
        description={
          agentId
            ? "Your agent is ready. Choose where new confirmed bugs from your agents go."
            : "Send each new confirmed finding to your channels."
        }
        onClose={close}
      >
        <div className="chat-destinations">
          {(["slack", "discord"] as const).map((chatKind) => (
            <ChatDestination
              key={chatKind}
              kind={chatKind}
              status={statuses.find((status) => status.kind === chatKind)}
              request={request}
              refresh={refresh}
              notify={notify}
              agentId={agentId}
            />
          ))}
        </div>
        <details className="chat-advanced">
          <summary>Use a webhook URL or automation</summary>
          <p className="hint">
            Use this for a webhook you already made, GitHub Actions, or your own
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
        </details>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}
