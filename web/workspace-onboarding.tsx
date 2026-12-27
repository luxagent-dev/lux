import { ReadError, useRead } from "./read-error.tsx";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import {
  workspaceRoleLabels,
  type WorkspaceRole,
} from "../src/workspace-roles.ts";
import type {
  WorkspaceDetails,
  WorkspaceInvitationPreview,
} from "../src/workspace-inputs.ts";
import { navigate, type RequestFn } from "./model.ts";
import { CloseIcon } from "./icons.tsx";
import { selectWorkspace } from "./workspace-selection.ts";
import { WorkspaceTile } from "./workspace-switcher.tsx";
import {
  InvitationLinks,
  invitationsTitle,
  InviteForm,
  workspaceRoleDescriptions,
  type CreatedInvitation,
} from "./workspace-members.tsx";

function Brand() {
  return (
    <a
      className="app-brand onboarding-brand"
      href="/#findings"
      aria-label="Lux home"
    >
      <img src="/logo.png" alt="" width={36} height={36} />
      <span className="app-brand-label">Lux</span>
    </a>
  );
}

function OnboardingProgress({ step }: { step: 1 | 2 }) {
  return (
    <div
      className="onboarding-progress"
      role="img"
      aria-label={`Step ${step} of 2`}
    >
      <span data-done="true" />
      <span data-done={step === 2} />
    </div>
  );
}

function OnboardingFrame({
  children,
  onCancel,
  label,
  step,
}: {
  children: ReactNode;
  onCancel?: () => void;
  label: string;
  step?: 1 | 2;
}) {
  return (
    <div className="onboarding">
      <header className="onboarding-top">
        <Brand />
        {step ? <OnboardingProgress step={step} /> : null}
        <div className="onboarding-top-action">
          {onCancel ? (
            <Button variant="ghost" icon={<CloseIcon />} onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
        </div>
      </header>
      <main className="onboarding-body" aria-label={label}>
        {children}
      </main>
    </div>
  );
}

const leave = () => {
  if (history.length > 1) history.back();
  else navigate("findings");
};

/** Creates a company workspace, then invites its first members. */
export function CreateWorkspace({
  request,
  step,
}: {
  request: RequestFn;
  step: "name" | "invite";
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [workspace, setWorkspace] = useState<WorkspaceDetails>();
  const [created, setCreated] = useState<CreatedInvitation[]>([]);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const details = await request<WorkspaceDetails>("/api/workspace");
      if (!signal.aborted) setWorkspace(details);
    },
    [request],
  );
  const readError = useRead(step === "invite" ? load : undefined);
  const open = () => navigate("findings");
  if (step === "invite")
    return (
      <OnboardingFrame label="Invite people" step={2}>
        {created.length ? (
          <h1>{invitationsTitle(created)}</h1>
        ) : workspace ? (
          <h1>Invite people to {workspace.name}</h1>
        ) : null}
        {readError && <ReadError {...readError} />}
        {created.length ? (
          <>
            <InvitationLinks
              invitations={created}
              needsAccount={workspace?.inviteesNeedAccount ?? false}
            />
            <div className="onboarding-actions stack">
              <Button className="primary-action" onClick={open}>
                Open {workspace?.name}
              </Button>
            </div>
          </>
        ) : workspace ? (
          workspace.directoryEnabled ? (
            <>
              <p className="onboarding-text">
                Your company directory manages members.
              </p>
              <div className="onboarding-actions stack">
                <Button className="primary-action" onClick={open}>
                  Open {workspace.name}
                </Button>
              </div>
            </>
          ) : (
            <InviteForm
              request={request}
              workspaceName={workspace.name}
              emails={workspace.emailsInvitations}
              needsAccount={workspace.inviteesNeedAccount}
              onCreated={setCreated}
              secondary={
                <Button variant="ghost" onClick={open}>
                  Skip for now
                </Button>
              }
            />
          )
        ) : !readError ? (
          <p role="status">Loading…</p>
        ) : null}
      </OnboardingFrame>
    );
  return (
    <OnboardingFrame
      label="Create a company workspace"
      onCancel={leave}
      step={1}
    >
      <h1>Create a company workspace</h1>
      {error ? <Banner variant="error">{error}</Banner> : null}
      <form
        className="onboarding-form"
        aria-busy={busy}
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setError("");
          void request<{ owner: string }>("/api/workspaces", "POST", {
            name: name.trim(),
          })
            .then((result) =>
              selectWorkspace(result.owner, false, "#new-workspace/invite"),
            )
            .catch((cause) => {
              setError(cause.message);
              setBusy(false);
            });
        }}
      >
        <Input
          label="Name"
          placeholder="Your company or team"
          value={name}
          onValueChange={setName}
          maxLength={100}
          required
          autoFocus
          disabled={busy}
        />
        <Button
          type="submit"
          className="primary-action"
          disabled={busy || !name.trim()}
        >
          Continue
        </Button>
      </form>
    </OnboardingFrame>
  );
}

function article(role: string) {
  return /^[aeiou]/i.test(role) ? "an" : "a";
}

/** The page someone sees when they open an invitation link. */
export function JoinWorkspace({
  request,
  token,
  accountEmail,
  signOut,
}: {
  request: RequestFn;
  token: string;
  accountEmail?: string;
  signOut?: () => void;
}) {
  const [preview, setPreview] = useState<WorkspaceInvitationPreview>();
  const [failure, setFailure] = useState<"gone" | "retry" | "checking">();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    void request<WorkspaceInvitationPreview>(
      "/api/workspace/invitations/preview",
      "POST",
      { token },
    )
      .then((result) => {
        if (!current) return;
        if (
          typeof result?.workspaceName !== "string" ||
          typeof result.email !== "string" ||
          typeof result.emailMatches !== "boolean" ||
          (result.invitedBy !== null && typeof result.invitedBy !== "string") ||
          !["pending", "joined", "expired", "accepted"].includes(
            result.status,
          ) ||
          !Object.hasOwn(workspaceRoleLabels, result.role)
        ) {
          setFailure("retry");
          return;
        }
        setPreview(result);
      })
      .catch((cause) => {
        if (!current) return;
        const status = cause?.status;
        setFailure(status === 400 || status === 404 ? "gone" : "retry");
      });
    return () => {
      current = false;
    };
  }, [request, token, attempt]);
  const notNow = () => location.assign("/#findings");
  const role = preview?.role as WorkspaceRole | undefined;
  const roleName = role ? workspaceRoleLabels[role].toLowerCase() : "";
  const progress = preview?.status === "joined" ? "Opening…" : "Joining…";
  const join = () => {
    if (busy) return;
    setBusy(true);
    void request<{ owner: string }>(
      "/api/workspace/invitations/accept",
      "POST",
      {
        token,
      },
    )
      .then((result) => selectWorkspace(result.owner, false, "#findings"))
      .catch((cause) => {
        setError(cause.message);
        setBusy(false);
      });
  };
  return (
    <OnboardingFrame label="Join a workspace">
      <div className="join">
        {!preview ? (
          failure === "gone" ? (
            <>
              <h1>This invitation isn’t available</h1>
              <p className="onboarding-text">
                It may have been canceled. Ask the person who invited you for a
                new link.
              </p>
              <div className="onboarding-actions stack">
                <Button className="primary-action" onClick={notNow}>
                  Go to Lux
                </Button>
              </div>
            </>
          ) : failure ? (
            <>
              <h1>Could not load the invitation</h1>
              <div className="onboarding-actions stack">
                <Button
                  className="primary-action"
                  aria-disabled={failure === "checking"}
                  onClick={() => {
                    if (failure === "checking") return;
                    setFailure("checking");
                    setAttempt((value) => value + 1);
                  }}
                >
                  {failure === "checking" ? "Checking…" : "Try again"}
                </Button>
                <Button variant="ghost" onClick={notNow}>
                  Go to Lux
                </Button>
              </div>
            </>
          ) : (
            <p role="status">Loading invitation…</p>
          )
        ) : (
          <>
            <span className="sr-only" role="status">
              {busy ? progress : ""}
            </span>
            <WorkspaceTile name={preview.workspaceName} size="large" />
            <h1>
              {preview.status === "joined"
                ? `You’re a member of ${preview.workspaceName}`
                : `Join ${preview.workspaceName}`}
            </h1>
            {preview.status === "pending" ? (
              <p className="onboarding-text">
                {preview.invitedBy ?? "An administrator"} invited you as{" "}
                {article(roleName)} {roleName}.{" "}
                {role ? `${workspaceRoleDescriptions[role]}.` : ""}
              </p>
            ) : preview.status === "expired" ? (
              <p className="onboarding-text">
                This invitation expired. Ask{" "}
                {preview.invitedBy ?? "an administrator"} for a new link.
              </p>
            ) : preview.status === "accepted" ? (
              <p className="onboarding-text">
                Someone already used this invitation. Ask{" "}
                {preview.invitedBy ?? "an administrator"} for a new link.
              </p>
            ) : null}
            {preview.status === "pending" && !preview.emailMatches ? (
              <Banner variant="alert">
                This invitation is for {preview.email}.{" "}
                {accountEmail ? `You’re signed in as ${accountEmail}. ` : ""}
                Sign in with {preview.email} to join.
              </Banner>
            ) : null}
            {error ? <Banner variant="error">{error}</Banner> : null}
            {preview.status === "pending" && accountEmail ? (
              <div className="join-account">
                <span className="member-avatar" aria-hidden="true">
                  {accountEmail.charAt(0).toUpperCase()}
                </span>
                <span className="join-account-email">{accountEmail}</span>
                {signOut ? (
                  <Button variant="ghost" onClick={signOut}>
                    Use another account
                  </Button>
                ) : null}
              </div>
            ) : null}
            <div className="onboarding-actions stack">
              {preview.status === "joined" ||
              (preview.status === "pending" && preview.emailMatches) ? (
                <Button
                  className="primary-action"
                  onClick={join}
                  aria-disabled={busy}
                  aria-busy={busy}
                >
                  <span className="join-label">
                    {busy
                      ? progress
                      : `${preview.status === "joined" ? "Open" : "Join"} ${preview.workspaceName}`}
                  </span>
                </Button>
              ) : null}
              <Button variant="ghost" onClick={notNow} disabled={busy}>
                {preview.status === "pending" ? "Not now" : "Go to Lux"}
              </Button>
            </div>
          </>
        )}
      </div>
    </OnboardingFrame>
  );
}
