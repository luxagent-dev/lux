"use client";
import { useUnsavedChanges } from "./use-unsaved-changes";
import { Options } from "./direct-connection";
import ArcButton from "./uiarc/button/button";

import { JiraRecovery } from "./jira-recovery.tsx";
import { ReadError, useRead } from "./read-error.tsx";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import type { RequestFn } from "./model.ts";
import { ServiceLogo } from "./icons.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import type { ReportSummary } from "./connection-summary.ts";

type Status =
  | { connected: false }
  | {
      connected: true;
      site: string;
      email: string;
      projectKey: string;
      projectName: string;
    };
type Link = { key: string; url: string };
type FindingJira = {
  pending?: boolean;
  issue: (Link & { status?: { name: string; category: string } | null }) | null;
  project: { key: string; name: string } | null;
};
const projectLabel = (status: Extract<Status, { connected: true }>) =>
  `${status.projectName} (${status.projectKey})`;

export function JiraConnection({
  compact = false,
  manage = true,
  direct = false,
  afterSave,
  request,
  onSummary,
}: {
  request: RequestFn;
  onSummary: ReportSummary;
  compact?: boolean;
  manage?: boolean;
  direct?: boolean;
  afterSave?: () => void;
}) {
  const [status, setStatus] = useState<Status>();
  const [editing, setEditing] = useState(direct);
  const [form, setForm] = useState({
    siteUrl: "",
    email: "",
    apiToken: "",
    projectKey: "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setStatus(await request<Status>("/api/integrations/jira"));
  }, [request]);
  const readError = useRead(load, "Could not load Jira.");
  const unavailable = !!readError;
  useEffect(() => {
    onSummary(
      status?.connected
        ? {
            state: "connected",
            detail: `${projectLabel(status)} on ${status.site}`,
          }
        : status
          ? { state: "off", detail: "Not connected" }
          : unavailable
            ? { state: "unavailable" }
            : { state: "loading" },
    );
  }, [status, unavailable, onSummary]);

  const act = async (action: () => Promise<Status>) => {
    setBusy(true);
    setError("");
    try {
      setStatus(await action());
      setEditing(false);
      afterSave?.();
      setForm((value) => ({ ...value, apiToken: "" }));
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not update Jira.",
      );
    } finally {
      setBusy(false);
    }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    void act(() => request<Status>("/api/integrations/jira", "PUT", form));
  };
  const field = (key: keyof typeof form) => ({
    value: form[key],
    disabled: busy,
    onValueChange: (value: string) => setForm({ ...form, [key]: value }),
  });
  useUnsavedChanges(
    compact && editing && !busy && Object.values(form).some(Boolean),
  );
  if (compact && !editing)
    return (
      <>
        {manage && status && (
          <ArcButton
            size="sm"
            variant="secondary"
            aria-label={status.connected ? "Change Jira" : "Connect Jira"}
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            {status.connected ? "Change" : "Connect"}
          </ArcButton>
        )}
        {manage && status?.connected && (
          <Options
            service="Jira"
            busy={busy}
            disconnect={() =>
              void act(() =>
                request<Status>("/api/integrations/jira", "DELETE"),
              )
            }
          />
        )}
        {readError && <ReadError {...readError} />}
        {error && <p role="alert">{error}</p>}
      </>
    );
  return (
    <div className="connection-panel-body">
      {!editing ? (
        <p>
          {status?.connected
            ? `New issues go to ${projectLabel(status)}. Signed in as ${status.email}.`
            : "Create Jira issues from findings."}
        </p>
      ) : null}
      {!editing ? (
        <p className="hint">
          Status sync is not available in Jira. Jira does not send issue updates
          to API token connections, so moving a Jira issue to Done cannot mark
          its finding fixed. Linear supports this.
        </p>
      ) : null}
      {editing ? (
        <form className="jira-form" onSubmit={save}>
          <Input
            label="Jira site"
            type="url"
            required
            placeholder="https://your-team.atlassian.net"
            autoComplete="off"
            spellCheck={false}
            {...field("siteUrl")}
          />
          <Input
            label="Atlassian email"
            type="email"
            required
            autoComplete="off"
            {...field("email")}
          />
          <Input
            label="API token"
            type="password"
            required
            autoComplete="off"
            {...field("apiToken")}
          />
          <Input
            label="Project key"
            required
            placeholder="WEB"
            autoComplete="off"
            spellCheck={false}
            {...field("projectKey")}
          />
          <p className="hint">
            <a
              href="https://id.atlassian.com/manage-profile/security/api-tokens"
              target="_blank"
              rel="noreferrer"
            >
              Create an API token
            </a>{" "}
            with your Atlassian account. Lux files new issues as Bug when the
            project has that type.
          </p>
          <div className="chat-actions">
            <Button type="submit" disabled={busy}>
              {busy ? "Checking…" : "Save Jira"}
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setForm({ ...form, apiToken: "" });
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : status?.connected ? (
        <div className="chat-actions">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            Change project or token
          </Button>
          <Button
            variant="secondary-destructive"
            disabled={busy}
            onClick={() =>
              void act(() =>
                request<Status>("/api/integrations/jira", "DELETE"),
              )
            }
          >
            Disconnect Jira
          </Button>
        </div>
      ) : (
        <div className="chat-actions">
          <Button disabled={!status || busy} onClick={() => setEditing(true)}>
            Connect Jira
          </Button>
        </div>
      )}
      {readError && <ReadError {...readError} />}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Loading -> ready (connected or not, linked or not) or failed. Creating
// reuses an existing issue, so a retry after a lost response is safe.
export function JiraFindingDialog({
  id,
  request,
  close,
}: {
  id: string;
  request: RequestFn;
  close: () => void;
}) {
  const [state, setState] = useState<FindingJira>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const link = state?.issue;
  const project = state?.project;
  useEffect(() => {
    let active = true;
    request<FindingJira>(`/api/findings/${id}/jira`)
      .then((value) => {
        if (active) setState(value);
      })
      .catch((cause) => {
        if (active)
          setError(
            cause instanceof Error ? cause.message : "Could not load Jira.",
          );
      });
    return () => {
      active = false;
    };
  }, [id, request]);
  const create = async (jiraKey?: string) => {
    setBusy(true);
    setError("");
    try {
      const issue = await request<Link>(`/api/findings/${id}/jira`, "POST", {
        jiraKey,
      });
      setState((value) => value && { ...value, issue });
    } catch (cause) {
      const current = await request<FindingJira>(
        `/api/findings/${id}/jira`,
      ).catch(() => undefined);
      if (current) setState(current);
      if (current?.issue) return;
      setError(
        cause instanceof Error ? cause.message : "Could not create the issue.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root
      open
      disablePointerDismissal={busy}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogFrame
        id="finding-jira"
        title="Jira issue"
        headingIcon={<ServiceLogo service="jira" />}
        onClose={() => !busy && close()}
        footer={
          link ? (
            <>
              <Button variant="secondary" onClick={close}>
                Close
              </Button>
              <LinkButton href={link.url} target="_blank" rel="noreferrer">
                Open {link.key}
              </LinkButton>
            </>
          ) : project ? (
            <>
              <Button variant="secondary" disabled={busy} onClick={close}>
                Cancel
              </Button>
              <Button
                className="primary-action"
                aria-busy={busy}
                disabled={busy}
                onClick={() => void create()}
              >
                {state?.pending
                  ? "Check for issue"
                  : busy
                    ? "Creating…"
                    : "Create Jira issue"}
              </Button>
            </>
          ) : (
            <Button variant="secondary" onClick={close}>
              Close
            </Button>
          )
        }
      >
        {link ? (
          <>
            <p>
              This finding is linked to {link.key}.
              {state?.issue?.status
                ? ` Jira shows it as ${state.issue.status.name}.`
                : ""}
            </p>
            <p className="hint">
              Status sync is not available in Jira. Jira does not send issue
              updates to API token connections, so Lux reads the status when you
              open this.
            </p>
          </>
        ) : project && state?.pending ? (
          <JiraRecovery busy={busy} link={(key) => void create(key)} />
        ) : project ? (
          <p>
            Lux will create an issue in {project.name} ({project.key}) with the
            report and reproduction steps.
          </p>
        ) : state ? (
          <p>Connect Jira in Settings, under Connections, first.</p>
        ) : !error ? (
          <p role="status">Loading Jira…</p>
        ) : null}
        {error ? (
          <p role="alert" className="form-error">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}
