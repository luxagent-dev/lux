"use client";
import { keptPagesOf, linearContextPath } from "./early-reads.ts";
import { Handoff, Options } from "./direct-connection";

import { RoutedIssue } from "./routed-issue.tsx";
import { ReadError, useRead } from "./read-error.tsx";
import { workspaceApi } from "./workspace-api.ts";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type FormEvent,
  type Ref,
} from "react";
import { Button, LinkButton } from "./arc/button.tsx";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Menu } from "./arc/menu.tsx";
import { Input } from "./arc/field.tsx";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Select } from "./arc/select.tsx";
import type { Finding } from "../src/domain.ts";
import type { RequestFn } from "./model.ts";
import { ControlTooltip } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import { DownIcon, ServiceLogo } from "./icons.tsx";
import { Pending, PlaceholderButton } from "./loading.tsx";
import { leaveFor } from "./leave.ts";
import type { ReportSummary } from "./connection-summary.ts";

type Status = {
  connected: boolean;
  workspace?: string;
  // False for connections made before status sync; they must reconnect.
  syncsStatus?: boolean;
};
type Team = { id: string; name: string; key: string };
type Issue = { id: string; identifier: string; title: string; url: string };
type Link = Pick<Issue, "id" | "identifier" | "url"> & {
  state?: { name: string; type: string } | null;
};

function LinearMark() {
  return <ServiceLogo service="linear" size={14} />;
}

export function LinearConnection({
  compact = false,
  manage = true,
  request,
  onSummary,
}: {
  request: RequestFn;
  onSummary: ReportSummary;
  compact?: boolean;
  manage?: boolean;
}) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setStatus(await request<Status>("/api/integrations/linear"));
  }, [request]);
  const readError = useRead(load, "Could not load Linear.");
  const unavailable = !!readError;
  useEffect(() => {
    onSummary(
      status?.connected
        ? {
            state: "connected",
            detail:
              (status.workspace ?? "Connected") +
              (compact && !status.syncsStatus ? " · Status sync off" : ""),
          }
        : status
          ? { state: "off", detail: "Not connected" }
          : unavailable
            ? { state: "unavailable" }
            : { state: "loading" },
    );
  }, [compact, status, unavailable, onSummary]);

  const disconnect = async () => {
    setBusy(true);
    setError("");
    try {
      setStatus(await request<Status>("/api/integrations/linear", "DELETE"));
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not disconnect Linear.",
      );
    } finally {
      setBusy(false);
    }
  };
  if (compact)
    return (
      <>
        {manage && status && (!status.connected || !status.syncsStatus) && (
          <Handoff
            label={status.connected ? "Reconnect" : "Connect"}
            service="Linear"
            path="/api/integrations/linear/start"
            refresh={load}
            disabled={busy}
          />
        )}
        {manage && status?.connected && (
          <Options service="Linear" disconnect={disconnect} busy={busy} />
        )}
        {readError && <ReadError {...readError} />}
        {error && <p role="alert">{error}</p>}
      </>
    );
  return (
    <div className="connection-panel-body">
      <p>
        {!status?.connected
          ? "Create or link Linear issues from findings, and keep their status in sync."
          : status.syncsStatus
            ? `Lux keeps linked issues in ${status.workspace} in sync. Moving an issue to Done marks its finding fixed, and Lux posts the fix check result back to the issue.`
            : `Lux can create and link issues in ${status.workspace}. Reconnect to keep their status in sync.`}
      </p>
      <div className="chat-actions">
        {status?.connected && !status.syncsStatus ? (
          <Button
            icon={<LinearMark />}
            disabled={busy}
            onClick={() => {
              leaveFor(workspaceApi("/api/integrations/linear/start"));
            }}
          >
            Reconnect Linear
          </Button>
        ) : null}
        {status?.connected ? (
          <Button
            variant="danger"
            icon={<LinearMark />}
            disabled={busy}
            onClick={() => void disconnect()}
          >
            Disconnect Linear
          </Button>
        ) : (
          <Button
            icon={<LinearMark />}
            disabled={!status || busy}
            onClick={() => {
              leaveFor(workspaceApi("/api/integrations/linear/start"));
            }}
          >
            Connect Linear
          </Button>
        )}
      </div>
      {!status?.connected ? (
        <p className="hint">
          Lux asks for read and write access so it can create issues, move
          linked issues when a fix check settles, and comment with the result.
        </p>
      ) : null}
      {readError && <ReadError {...readError} />}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

type Context = Status & {
  route?: {
    tracker: import("../src/issue-inputs.ts").Tracker;
    label: string;
    key?: string;
    url?: string;
  };
  link: Link | null;
  destination: { id: string; name: string } | null;
  state: "ready" | "creating" | "uncertain" | "linked";
  canSaveDefault: boolean;
};
type Mode = "create" | "link";
type LinearFinding = Pick<
  Finding,
  "id" | "projectId" | "title" | "status" | "expected" | "actual" | "steps"
>;
type Operation =
  | { state: "idle" }
  | { state: "creating" }
  | { state: "error"; message: string };

/** What a menu beside the button can ask for. */
export type LinearActions = { open: (step: Mode) => void };

export function LinearFindingAction({
  ref,
  onReady,
  onRouted,
  finding,
  request,
  resume,
  onResumeHandled,
  readOnly = false,
  primary = false,
}: {
  ref?: Ref<LinearActions>;
  /** Whether an issue can be made or linked now. The caller's own menu then
      offers both, so the button stands alone. */
  onReady?: (ready: boolean) => void;
  onRouted?: (value: boolean) => void;
  /** The filled button of the bar it sits in. */
  primary?: boolean;
  /** Shows a linked issue without offering to create one. */
  readOnly?: boolean;
  finding: LinearFinding;
  request: RequestFn;
  resume?: boolean;
  onResumeHandled: () => void;
}) {
  // What was read before shows while it is read again.
  const [context, setContext] = useState(() =>
    keptPagesOf(request).get<Context>(linearContextPath(finding.id)),
  );
  const [operation, setOperation] = useState<Operation>({ state: "idle" });
  // The dialog opens on the step the user asked for.
  const [open, setOpen] = useState<Mode>();
  // loading -> known (context set) or unknown (the load failed).
  const [loaded, setLoaded] = useState(!!context);
  const optionsTrigger = useRef<HTMLButtonElement>(null);
  // A failed background load stays quiet: the button loads it again and
  // reports a failure only after the user asks for an issue.
  useEffect(() => {
    let active = true;
    const keep = keptPagesOf(request).reading();
    void request<Context>(linearContextPath(finding.id))
      .then((value) => {
        if (!active) return;
        keep(linearContextPath(finding.id), value);
        setContext(value);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [finding.id, request]);
  useEffect(() => {
    if (resume) setOpen("create");
  }, [resume]);
  useImperativeHandle(ref, () => ({ open: setOpen }), []);
  useEffect(() => onRouted?.(!!context?.route), [onRouted, context?.route]);
  const ready =
    !context?.route && !!context?.connected && !context.link && !readOnly;
  useEffect(() => onReady?.(ready), [onReady, ready]);
  const reload = async () => {
    const value = await request<Context>(
      `/api/findings/${finding.id}/linear/context`,
    );
    setContext(value);
    return value;
  };
  const create = async () => {
    if (operation.state === "creating") return;
    setOperation({ state: "creating" });
    try {
      const current = context || (await reload());
      if (!current.destination && current.state === "ready") {
        setOpen("create");
        setOperation({ state: "idle" });
        return;
      }
      const link = await request<Link>(
        `/api/findings/${finding.id}/linear`,
        "POST",
        {},
      );
      setContext({ ...current, link, state: "linked" });
      setOperation({ state: "idle" });
    } catch (cause) {
      await reload().catch(() => {});
      setOperation({
        state: "error",
        message:
          cause instanceof Error
            ? cause.message
            : "Could not create the issue.",
      });
    }
  };
  const close = () => {
    setOpen(undefined);
    onResumeHandled();
  };
  // Without a connection there is no issue to create yet, so the action
  // names the step that comes first.
  const needsConnection = !!context && !context.connected;
  const checking =
    context?.state === "uncertain" || context?.state === "creating";
  const createLabel = needsConnection
    ? "Connect Linear"
    : operation.state === "creating"
      ? checking
        ? "Checking Linear…"
        : "Creating issue…"
      : checking
        ? "Check Linear issue"
        : "Create Linear issue";
  if (context?.route && !context.link) {
    const { key, url, tracker } = context.route;
    if (key && url)
      return (
        <LinkButton href={url} target="_blank" rel="noopener noreferrer">
          {key}
        </LinkButton>
      );
    if (
      readOnly ||
      !["confirmed", "suspected"].includes(finding.status) ||
      tracker === "lux"
    )
      return null;
    return (
      <RoutedIssue
        tracker={tracker}
        finding={finding}
        request={request}
        primary={primary}
      />
    );
  }
  if (!loaded)
    return (
      <div className="linear-finding-action">
        <Pending inline label="Loading Linear">
          <PlaceholderButton width={108} />
        </Pending>
      </div>
    );
  return (
    <div
      className="linear-finding-action"
      data-linear-ready={context ? true : undefined}
      data-primary={(primary && !context?.link && !readOnly) || undefined}
    >
      <div className="linear-finding-buttons">
        {context?.link ? (
          <LinkButton
            className="linear-finding-link"
            variant="secondary"
            href={context.link.url}
            target="_blank"
            rel="noreferrer"
            icon={<LinearMark />}
          >
            Open {context.link.identifier}
          </LinkButton>
        ) : null}
        {context?.link?.state ? (
          <span
            className="linear-issue-state"
            data-type={context.link.state.type}
          >
            {context.link.state.name}
          </span>
        ) : null}
        {context?.link || readOnly ? null : (
          <div className="linear-create" role="group" aria-label="Linear">
            <ControlTooltip
              label={
                needsConnection
                  ? "Connect Linear to turn findings into issues"
                  : checking
                    ? "See whether Linear saved the issue"
                    : "Create an issue from this finding"
              }
              portal
              placement="below"
            >
              <Button
                variant={primary ? "primary" : "secondary"}
                icon={onReady ? undefined : <LinearMark />}
                aria-label={createLabel}
                disabled={operation.state === "creating"}
                onClick={() => {
                  if (
                    context?.connected &&
                    (context.destination || context.state !== "ready")
                  )
                    void create();
                  else {
                    setOpen("create");
                    if (!context)
                      void reload().catch(() =>
                        setOperation({
                          state: "error",
                          message: "Could not reach Linear. Try again.",
                        }),
                      );
                  }
                }}
              >
                <span className="linear-create-label">{createLabel}</span>
              </Button>
            </ControlTooltip>
            {context?.connected && !onReady ? (
              <Menu
                onOpenChange={(value, details) => {
                  if (!value && details.reason === "escape-key")
                    requestAnimationFrame(() =>
                      optionsTrigger.current?.focus(),
                    );
                }}
              >
                <ControlTooltip
                  label="More Linear actions"
                  portal
                  placement="below"
                >
                  <Menu.Trigger
                    render={
                      <Button
                        ref={optionsTrigger}
                        variant={primary ? "primary" : "secondary"}
                        shape="square"
                        className="linear-more-trigger"
                        aria-label="More Linear actions"
                        disabled={operation.state === "creating"}
                        icon={<DownIcon size={12} />}
                      />
                    }
                  />
                </ControlTooltip>
                <Menu.Content align="end" side="top">
                  <Menu.Item onClick={() => setOpen("create")}>
                    Choose a team
                  </Menu.Item>
                  <Menu.Item onClick={() => setOpen("link")}>
                    Link an existing issue
                  </Menu.Item>
                </Menu.Content>
              </Menu>
            ) : null}
          </div>
        )}
      </div>
      {operation.state === "error" ? (
        <p className="form-error" role="alert">
          {operation.message}
        </p>
      ) : null}
      {open && context ? (
        <LinearFindingDialog
          finding={finding}
          context={context}
          initialMode={open}
          request={request}
          close={close}
          saved={(link, destination) => {
            setContext({
              ...context,
              link,
              state: "linked",
              destination: destination || context.destination,
            });
            setOperation({ state: "idle" });
            close();
          }}
        />
      ) : null}
    </div>
  );
}

export function LinearFindingDialog({
  finding,
  context,
  initialMode = "create",
  request,
  close,
  saved,
}: {
  finding: LinearFinding;
  context: Context;
  initialMode?: Mode;
  request: RequestFn;
  close: () => void;
  saved: (link: Link, destination?: Context["destination"]) => void;
}) {
  const [teams, setTeams] = useState<Team[]>([]);
  const [teamId, setTeamId] = useState(context.destination?.id || "");
  const [remember, setRemember] = useState(!context.destination);
  const [mode, setMode] = useState<Mode>(initialMode);
  const [query, setQuery] = useState(finding.title.slice(0, 100));
  const [issues, setIssues] = useState<Issue[]>();
  const [phase, setPhase] = useState<"loading" | "editing" | "saving">(
    context.connected ? "loading" : "editing",
  );
  const [error, setError] = useState("");
  useEffect(() => {
    if (!context.connected) return;
    let active = true;
    void request<Team[]>(`/api/findings/${finding.id}/linear/teams`)
      .then((items) => {
        if (!active) return;
        setTeams(items);
        setTeamId((id) =>
          items.some((team) => team.id === id) ? id : items[0]?.id || "",
        );
        setPhase("editing");
      })
      .catch((cause) => {
        if (active) {
          setError(cause.message);
          setPhase("editing");
        }
      });
    return () => {
      active = false;
    };
  }, [finding.id, request, context.connected]);
  const busy = phase === "saving";
  const send = async (body: { teamId: string } | { issueId: string }) => {
    if (busy) return;
    setPhase("saving");
    setError("");
    try {
      let destination: Context["destination"] | undefined;
      if ("teamId" in body && remember && context.canSaveDefault)
        destination = await request(
          `/api/projects/${finding.projectId}/linear`,
          "PUT",
          { teamId },
        );
      const link = await request<Link>(
        `/api/findings/${finding.id}/linear`,
        "POST",
        body,
      );
      saved(link, destination);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not link the issue.",
      );
      setPhase("editing");
    }
  };
  const search = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setPhase("saving");
    setError("");
    try {
      setIssues(
        await request<Issue[]>(
          `/api/findings/${finding.id}/linear/search`,
          "POST",
          { query },
        ),
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not search Linear.",
      );
    } finally {
      setPhase("editing");
    }
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(value) => {
        if (!value && !busy) close();
      }}
      disablePointerDismissal={busy}
    >
      <DialogFrame
        id="linear-finding-dialog"
        title={
          context.link
            ? "Linked Linear issue"
            : context.connected
              ? "Linear issue"
              : "Connect Linear"
        }
        headingIcon={<LinearMark />}
        onClose={close}
        closeDisabled={busy}
        footer={
          !context.link && context.connected && mode === "create" ? (
            <>
              <Button variant="secondary" disabled={busy} onClick={close}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={phase !== "editing" || !teamId}
                onClick={() => void send({ teamId })}
              >
                {busy ? "Creating issue…" : "Create issue"}
              </Button>
            </>
          ) : undefined
        }
      >
        <div className="linear-issue-form">
          {context.link ? (
            <a href={context.link.url} target="_blank" rel="noreferrer">
              Open {context.link.identifier}
            </a>
          ) : !context.connected ? (
            <>
              <p>
                Lux creates an issue from this finding and keeps its status in
                sync. You return here after you approve access in Linear.
              </p>
              <Button
                variant="primary"
                icon={<LinearMark />}
                onClick={() =>
                  leaveFor(
                    workspaceApi(
                      `/api/integrations/linear/start?findingId=${encodeURIComponent(finding.id)}`,
                    ),
                  )
                }
              >
                Continue to Linear
              </Button>
            </>
          ) : (
            <>
              <div
                className="linear-mode"
                role="group"
                aria-label="Linear action"
              >
                <Button
                  variant={mode === "create" ? "secondary" : "ghost"}
                  aria-pressed={mode === "create"}
                  disabled={busy}
                  onClick={() => setMode("create")}
                >
                  Create issue
                </Button>
                <Button
                  variant={mode === "link" ? "secondary" : "ghost"}
                  aria-pressed={mode === "link"}
                  disabled={busy}
                  onClick={() => setMode("link")}
                >
                  Link existing issue
                </Button>
              </div>
              {mode === "create" ? (
                <>
                  <Select
                    label="Team"
                    aria-label="Linear team"
                    value={teamId || null}
                    disabled={phase !== "editing"}
                    placeholder={
                      phase === "loading" ? "Loading teams…" : "Choose a team"
                    }
                    items={Object.fromEntries(
                      teams.map((team) => [
                        team.id,
                        `${team.name} (${team.key})`,
                      ]),
                    )}
                    onValueChange={(value) => setTeamId(value || "")}
                  />
                  {context.canSaveDefault ? (
                    <Checkbox
                      label="Use this team for this project's findings"
                      checked={remember}
                      disabled={busy}
                      onCheckedChange={(value) => setRemember(value)}
                    />
                  ) : null}
                  <div className="linear-issue-preview">
                    <h3>{finding.title}</h3>
                    <dl>
                      <dt>Expected</dt>
                      <dd>{finding.expected}</dd>
                      <dt>Actual</dt>
                      <dd>{finding.actual}</dd>
                      <dt>Steps</dt>
                      <dd>{finding.steps}</dd>
                    </dl>
                  </div>
                </>
              ) : (
                <>
                  <form
                    className="linear-search"
                    onSubmit={(event) => void search(event)}
                  >
                    <Input
                      label="Search Linear issues"
                      value={query}
                      onValueChange={setQuery}
                      minLength={3}
                      maxLength={100}
                      required
                    />
                    <Button type="submit" variant="secondary" disabled={busy}>
                      Search
                    </Button>
                  </form>
                  {issues ? (
                    issues.length ? (
                      <ul className="linear-issue-matches">
                        {issues.map((issue) => (
                          <li key={issue.id}>
                            <a
                              href={issue.url}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {issue.identifier}: {issue.title}
                            </a>
                            <Button
                              variant="secondary"
                              disabled={busy}
                              onClick={() => void send({ issueId: issue.id })}
                            >
                              Link issue
                            </Button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p>No matching issues.</p>
                    )
                  ) : null}
                </>
              )}
            </>
          )}
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </DialogFrame>
    </Dialog.Root>
  );
}
