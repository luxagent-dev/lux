import { WorkspaceDirectorySettings } from "./workspace-directory.tsx";
import { WorkspaceSsoSettings } from "./workspace-sso.tsx";
import { workspaceRoles, workspaceRoleLabels } from "../src/workspace-roles.ts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Banner } from "@cloudflare/kumo/components/banner";
import type {
  WorkspaceSummary,
  WorkspaceDetails,
} from "../src/workspace-inputs.ts";
import type { RequestFn } from "./model.ts";

import { selectWorkspace } from "./workspace-selection.ts";

// Membership and execution settings share the existing workspace dialog.
export function WorkspaceManagement({
  request,
  onSessionsRevoked,
}: {
  request: RequestFn;
  onSessionsRevoked: () => void;
}) {
  const [list, setList] = useState<{
    workspaces: WorkspaceSummary[];
    current: string;
    actor: string;
  }>();
  const [details, setDetails] = useState<WorkspaceDetails>();
  const [name, setName] = useState("");
  const [newName, setNewName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<string>("viewer");
  const [inviteUrl, setInviteUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const invitation = new URL(location.href).searchParams.get("workspaceInvite");
  const load = useCallback(async () => {
    const next = await request<NonNullable<typeof list>>("/api/workspaces");
    setList(next);
    if (
      next.current !== next.actor &&
      next.workspaces.find((item) => item.owner === next.current)?.role !==
        "billing"
    ) {
      const workspace = await request<WorkspaceDetails>("/api/workspace");
      setDetails(workspace);
      setName(workspace.name);
    }
  }, [request]);
  useEffect(() => {
    void load().catch((cause) =>
      setError(
        cause instanceof Error ? cause.message : "Could not load workspaces.",
      ),
    );
  }, [load]);
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not update workspace.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      className="workspace-management"
      aria-label="Company workspaces"
      aria-busy={busy}
    >
      {error ? <Banner variant="error">{error}</Banner> : null}
      {list ? (
        <Select
          label="Current workspace"
          value={list.current}
          disabled={busy}
          onValueChange={(owner) => {
            const workspace = list.workspaces.find(
              (item) => item.owner === owner,
            );
            if (workspace) selectWorkspace(workspace.owner, workspace.personal);
          }}
          items={Object.fromEntries(
            list.workspaces.map((item) => [item.owner, item.name]),
          )}
        />
      ) : (
        <p role="status">Loading workspaces…</p>
      )}
      {invitation ? (
        <Button
          disabled={busy}
          onClick={() =>
            void act(async () => {
              const result = await request<{ owner: string }>(
                "/api/workspace/invitations/accept",
                "POST",
                { token: invitation },
              );
              selectWorkspace(result.owner);
            })
          }
        >
          Accept workspace invitation
        </Button>
      ) : null}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void act(async () => {
            const result = await request<{ owner: string }>(
              "/api/workspaces",
              "POST",
              { name: newName },
            );
            selectWorkspace(result.owner);
          });
        }}
      >
        <Input
          label="New company workspace"
          value={newName}
          onValueChange={setNewName}
          maxLength={100}
          required
          disabled={busy}
        />
        <Button type="submit" disabled={busy}>
          Create workspace
        </Button>
      </form>
      {details?.role === "admin" ? (
        <>
          <WorkspaceSsoSettings
            request={request}
            directoryEnabled={details.directoryEnabled}
            onSessionsRevoked={onSessionsRevoked}
          />
          <WorkspaceDirectorySettings request={request} changed={load} />
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void act(async () => {
                await request("/api/workspace", "PUT", { name });
                await load();
              });
            }}
          >
            <Input
              label="Workspace name"
              value={name}
              onValueChange={setName}
              maxLength={100}
              required
              disabled={busy}
            />
            <Button type="submit" disabled={busy}>
              Save name
            </Button>
          </form>
          {!details.directoryEnabled ? (
            <>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void act(async () => {
                    const result = await request<{ inviteUrl: string }>(
                      "/api/workspace/invitations",
                      "POST",
                      { email, role },
                    );
                    setInviteUrl(result.inviteUrl);
                    setEmail("");
                    await load();
                  });
                }}
              >
                <Input
                  label="Invite member"
                  type="email"
                  value={email}
                  onValueChange={setEmail}
                  required
                  disabled={busy}
                />
                <Select
                  label="Member role"
                  value={role}
                  onValueChange={(value) => setRole(String(value))}
                  items={Object.fromEntries(
                    workspaceRoles.map((value) => [
                      value,
                      workspaceRoleLabels[value],
                    ]),
                  )}
                  disabled={busy}
                />
                <Button type="submit" disabled={busy}>
                  Create invitation
                </Button>
              </form>
            </>
          ) : (
            <p>Manage members and roles in your company directory.</p>
          )}
          {inviteUrl ? (
            <Input label="Invitation link" value={inviteUrl} readOnly />
          ) : null}
          <h3>Members</h3>
          <ul className="workspace-member-list">
            {details.members.map((member) => (
              <li key={member.id}>
                <span>
                  {member.email || member.actor}
                  {member.actor === details.ownerActor ? " · Owner" : ""}
                </span>
                {member.actor !== details.ownerActor ? (
                  <div className="actions">
                    <Select
                      label={`Role for ${member.email || member.actor}`}
                      value={member.role}
                      disabled={busy || details.directoryEnabled}
                      items={Object.fromEntries(
                        workspaceRoles.map((value) => [
                          value,
                          workspaceRoleLabels[value],
                        ]),
                      )}
                      onValueChange={(value) =>
                        void act(async () => {
                          await request(
                            `/api/workspace/members/${member.id}`,
                            "PATCH",
                            { role: value },
                          );
                          await load();
                        })
                      }
                    />
                    {list?.actor === details.ownerActor ||
                    !details.ownerActive ? (
                      <Button
                        disabled={busy}
                        onClick={() => {
                          if (
                            window.confirm(
                              `Transfer workspace ownership to ${member.email || member.actor}?`,
                            )
                          )
                            void act(async () => {
                              await request("/api/workspace/transfer", "POST", {
                                memberId: member.id,
                              });
                              await load();
                            });
                        }}
                      >
                        Make owner
                      </Button>
                    ) : null}
                    <Button
                      disabled={busy || details.directoryEnabled}
                      onClick={() => {
                        if (
                          window.confirm(
                            `Remove ${member.email || member.actor} from this workspace?`,
                          )
                        )
                          void act(async () => {
                            await request(
                              `/api/workspace/members/${member.id}`,
                              "DELETE",
                            );
                            await load();
                          });
                      }}
                    >
                      Remove member
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          {details.invitations.map((invite) => (
            <div className="workspace-member-row" key={invite.id}>
              <span>{invite.email}</span>
              <Button
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await request(
                      `/api/workspace/invitations/${invite.id}`,
                      "DELETE",
                    );
                    await load();
                  })
                }
              >
                Cancel invitation
              </Button>
            </div>
          ))}
        </>
      ) : details ? (
        <p>
          {details.name} · {details.role}
        </p>
      ) : null}
    </section>
  );
}
