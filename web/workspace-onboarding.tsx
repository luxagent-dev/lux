import { useEffect, useState, type ReactNode } from "react";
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
  InviteForm,
  workspaceRoleDescriptions,
  type CreatedInvitation,
} from "./workspace-members.tsx";

function Brand() {
  return (
    <a
      className="app-brand onboarding-brand"
      href="/#feed"
      aria-label="Lux home"
    >
      <img src="/logo.png" alt="" width={36} height={36} />
      <span className="app-brand-label">Lux</span>
    </a>
  );
}

function OnboardingFrame({
  children,
  onCancel,
  label,
}: {
  children: ReactNode;
  onCancel?: () => void;
  label: string;
}) {
  return (
    <div className="onboarding">
      <header className="onboarding-top">
        <Brand />
        {onCancel ? (
          <Button variant="ghost" icon={<CloseIcon />} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </header>
      <main className="onboarding-body" aria-label={label}>
        {children}
      </main>
    </div>
  );
}

const leave = () => {
  if (history.length > 1) history.back();
  else navigate("feed");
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
  useEffect(() => {
    if (step !== "invite") return;
    void request<WorkspaceDetails>("/api/workspace")
      .then(setWorkspace)
      .catch((cause) => setError(cause.message));
  }, [request, step]);
  const open = () => navigate("feed");
  if (step === "invite")
    return (
      <OnboardingFrame label="Invite your team">
        <p className="onboarding-step">Step 2 of 2</p>
        <h1>
          {created.length ? "Share invitation links" : "Invite your team"}
        </h1>
        {error ? <Banner variant="error">{error}</Banner> : null}
        {created.length ? (
          <>
            <p className="onboarding-text">
              Send each person their link. They sign in with that email address
              to join.
            </p>
            <InvitationLinks invitations={created} />
            <div className="onboarding-actions">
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
              <div className="onboarding-actions">
                <Button className="primary-action" onClick={open}>
                  Open {workspace.name}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="onboarding-text">
                Add the people you work with. You can change roles later.
              </p>
              <InviteForm
                request={request}
                workspaceName={workspace.name}
                onCreated={setCreated}
                secondary={
                  <Button variant="ghost" onClick={open}>
                    Skip for now
                  </Button>
                }
              />
            </>
          )
        ) : !error ? (
          <p role="status">Loading…</p>
        ) : null}
      </OnboardingFrame>
    );
  return (
    <OnboardingFrame label="Create a company workspace" onCancel={leave}>
      <p className="onboarding-step">Step 1 of 2</p>
      <h1>Create a company workspace</h1>
      <p className="onboarding-text">
        Members share its agents, projects, findings and billing. Your personal
        workspace stays separate.
      </p>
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
        <div className="workspace-name-field">
          <WorkspaceTile name={name} size="large" />
          <Input
            label="Workspace name"
            placeholder="Your company or team"
            value={name}
            onValueChange={setName}
            maxLength={100}
            required
            autoFocus
            disabled={busy}
          />
        </div>
        <div className="onboarding-submit">
          <p className="onboarding-note">
            You’ll be the owner and an administrator.
          </p>
          <Button type="submit" className="primary-action" disabled={busy}>
            Continue
          </Button>
        </div>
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
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void request<WorkspaceInvitationPreview>(
      "/api/workspace/invitations/preview",
      "POST",
      { token },
    )
      .then(setPreview)
      .catch((cause) => setError(cause.message));
  }, [request, token]);
  const notNow = () => location.assign("/#feed");
  const role = preview?.role as WorkspaceRole | undefined;
  const roleName = role ? workspaceRoleLabels[role].toLowerCase() : "";
  const join = () => {
    setBusy(true);
    setError("");
    void request<{ owner: string }>(
      "/api/workspace/invitations/accept",
      "POST",
      {
        token,
      },
    )
      .then((result) => selectWorkspace(result.owner, false, "#feed"))
      .catch((cause) => {
        setError(cause.message);
        setBusy(false);
      });
  };
  return (
    <OnboardingFrame label="Join a workspace">
      <div className="join">
        {!preview ? (
          error ? (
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
          ) : (
            <p role="status">Loading invitation…</p>
          )
        ) : (
          <>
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
              {preview.status === "joined" ? (
                <Button
                  className="primary-action"
                  onClick={join}
                  disabled={busy}
                >
                  Open {preview.workspaceName}
                </Button>
              ) : preview.status === "pending" && preview.emailMatches ? (
                <Button
                  className="primary-action"
                  onClick={join}
                  disabled={busy}
                >
                  Join {preview.workspaceName}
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
