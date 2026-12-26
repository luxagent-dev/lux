"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Button } from "./arc/button.tsx";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "./arc/field.tsx";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Select } from "./arc/select.tsx";
import { DialogFrame } from "./ui.tsx";
import { accountNeeded } from "./workspace-members.tsx";
import type { FindingWorkspace, RequestFn } from "./model.ts";

type State = {
  key: string;
  name: string;
  category: "open" | "done" | "canceled";
};
type Team = {
  members: {
    userId: string;
    email: string;
    role: string;
    createdAt?: string | null;
  }[];
  invitations: { id: string; email: string; role: string; expiresAt: string }[];
};

export function FindingQueueSettingsDialog({
  workspace,
  request,
  readOnly,
  close,
  saved,
}: {
  workspace: FindingWorkspace;
  request: RequestFn;
  /** The person's role may read findings but not change them or their team. */
  readOnly: boolean;
  close: () => void;
  saved: () => void;
}) {
  const [tab, setTab] = useState<"team" | "workflow">("team");
  const [team, setTeam] = useState<Team>({ members: [], invitations: [] });
  const [states, setStates] = useState<State[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("member");
  const [invitation, setInvitation] = useState<{
    id: string;
    inviteUrl: string;
    needsAccount: boolean;
  }>();
  const [newState, setNewState] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const owner = workspace.owner;
  const isAdmin =
    !readOnly && (workspace.role === "admin" || workspace.role === "owner");
  const query = `?workspaceOwner=${encodeURIComponent(owner)}`;
  const refresh = async () => {
    const [nextTeam, nextWorkflow] = await Promise.all([
      request<Team>(`/api/findings/team${query}`),
      request<{ states: State[] }>(`/api/findings/workflow${query}`),
    ]);
    setTeam(nextTeam);
    setInvitation((current) =>
      nextTeam.invitations.some((invite) => invite.id === current?.id)
        ? current
        : undefined,
    );
    setStates(nextWorkflow.states);
  };
  useEffect(() => {
    void refresh().catch((cause) =>
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not load queue settings.",
      ),
    );
  }, [request, owner]);
  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
      saved();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not save queue settings.",
      );
    } finally {
      setBusy(false);
    }
  };
  const invite = async (event: FormEvent) => {
    event.preventDefault();
    await perform(async () => {
      const result = await request<NonNullable<typeof invitation>>(
        `/api/findings/team/invites${query}`,
        "POST",
        { email, role },
      );
      setInvitation(result);
      setEmail("");
    });
  };
  const saveWorkflow = () =>
    void perform(() =>
      request(`/api/findings/workflow${query}`, "PUT", { states }),
    );
  const addState = () => {
    const name = newState.trim();
    if (!name || states.length >= 12) return;
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^\d+|^_+|_+$/g, "")
        .slice(0, 32) || "state";
    let key = base;
    for (let number = 2; states.some((item) => item.key === key); number++)
      key = `${base.slice(0, 37)}_${number}`;
    setStates([...states, { key, name, category: "open" }]);
    setNewState("");
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame
        id="finding-queue-settings"
        title={workspace.current ? "Finding queue settings" : workspace.name}
        description={
          isAdmin
            ? "Manage team access and queue states. Queue changes keep a history."
            : "Who can open this queue, and the states a finding can have."
        }
        onClose={close}
        wide
        footer={
          <Button variant="secondary" onClick={close}>
            Done
          </Button>
        }
      >
        <div className="queue-settings-tabs">
          <Button
            variant={tab === "team" ? "secondary" : "ghost"}
            onClick={() => setTab("team")}
          >
            Team
          </Button>
          <Button
            variant={tab === "workflow" ? "secondary" : "ghost"}
            onClick={() => setTab("workflow")}
          >
            Workflow
          </Button>
        </div>
        {error ? (
          <p className="error-text" role="alert">
            {error}
          </p>
        ) : null}
        {tab === "team" ? (
          <section className="queue-settings-section">
            <h3>People with queue access</h3>
            {team.members.map((member) => (
              <LayerCard className="queue-team-row" key={member.userId}>
                <span>
                  {member.role === "owner" ? "Workspace owner" : member.email}
                </span>
                <span className="sub">{member.role}</span>
                {isAdmin && member.role !== "owner" ? (
                  <Button
                    variant="danger"
                    disabled={busy}
                    onClick={() =>
                      void perform(() =>
                        request(
                          `/api/findings/team/members/${encodeURIComponent(member.userId)}${query}`,
                          "DELETE",
                        ),
                      )
                    }
                  >
                    Remove
                  </Button>
                ) : null}
              </LayerCard>
            ))}
            {team.invitations.map((invite) => (
              <LayerCard className="queue-team-row" key={invite.id}>
                <span>{invite.email}</span>
                <span className="sub">
                  Invitation · expires{" "}
                  {new Date(invite.expiresAt).toLocaleDateString()}
                </span>
                {isAdmin ? (
                  <Button
                    variant="danger"
                    disabled={busy}
                    aria-label={`Cancel invitation for ${invite.email}`}
                    onClick={() =>
                      void perform(async () => {
                        await request(
                          `/api/findings/team/invites/${invite.id}${query}`,
                          "DELETE",
                        );
                        setInvitation((current) =>
                          current?.id === invite.id ? undefined : current,
                        );
                      })
                    }
                  >
                    Cancel invitation
                  </Button>
                ) : null}
              </LayerCard>
            ))}
            {isAdmin ? (
              <form
                className="queue-invite-form"
                onSubmit={(event) => void invite(event)}
              >
                <Input
                  label="Email address"
                  type="email"
                  required
                  value={email}
                  onValueChange={setEmail}
                  placeholder="person@example.com"
                />
                <Select
                  label="Role"
                  value={role}
                  items={{ member: "Member", admin: "Admin" }}
                  onValueChange={(value) => setRole(String(value))}
                />
                <Button
                  variant="primary"
                  type="submit"
                  disabled={busy || !email}
                >
                  Create invitation
                </Button>
              </form>
            ) : (
              <p>An admin manages team access and queue states.</p>
            )}
            {!workspace.current && !readOnly ? (
              <Button
                variant="danger"
                disabled={busy}
                onClick={() =>
                  void perform(() =>
                    request(`/api/findings/team/leave${query}`, "POST", {}),
                  )
                }
              >
                Leave this queue
              </Button>
            ) : null}
            {invitation ? (
              <div className="queue-invite-link">
                <Input
                  label="Invitation link"
                  value={invitation.inviteUrl}
                  readOnly
                />
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void navigator.clipboard.writeText(invitation.inviteUrl)
                  }
                >
                  Copy link
                </Button>
                <p>
                  The recipient must sign in with the invited email. This link
                  expires after seven days.
                  {invitation.needsAccount ? ` ${accountNeeded}` : null}
                </p>
              </div>
            ) : null}
          </section>
        ) : (
          <section className="queue-settings-section">
            <h3>Queue states</h3>
            <p>
              Open states stay in the active queue. Done and canceled states
              close a finding. Closing as canceled requires a reason. Marking a
              finding fixed requires a successful fix check.
            </p>
            {states.map((item, index) => (
              <div className="queue-workflow-row" key={item.key}>
                <Input
                  label={index === 0 ? "State name" : undefined}
                  aria-label={`State name for ${item.name}`}
                  value={item.name}
                  onValueChange={(name) =>
                    setStates(
                      states.map((state, position) =>
                        position === index ? { ...state, name } : state,
                      ),
                    )
                  }
                  disabled={!isAdmin}
                />
                <Select
                  aria-label={`Category for ${item.name}`}
                  value={item.category}
                  items={{ open: "Open", done: "Done", canceled: "Canceled" }}
                  onValueChange={(value) =>
                    setStates(
                      states.map((state, position) =>
                        position === index
                          ? { ...state, category: value as State["category"] }
                          : state,
                      ),
                    )
                  }
                  disabled={!isAdmin}
                />
                {isAdmin ? (
                  <Button
                    variant="danger"
                    disabled={busy || states.length <= 2}
                    onClick={() =>
                      setStates(
                        states.filter((_, position) => position !== index),
                      )
                    }
                  >
                    Remove state
                  </Button>
                ) : null}
              </div>
            ))}
            {isAdmin ? (
              <div className="queue-new-state">
                <Input
                  label="New state"
                  value={newState}
                  onValueChange={setNewState}
                  placeholder="Ready for review"
                  maxLength={60}
                />
                <Button
                  variant="secondary"
                  disabled={!newState.trim() || states.length >= 12}
                  onClick={addState}
                >
                  Add state
                </Button>
              </div>
            ) : null}
            {isAdmin ? (
              <Button
                variant="primary"
                className="queue-save-workflow"
                disabled={busy}
                onClick={saveWorkflow}
              >
                Save workflow
              </Button>
            ) : null}
          </section>
        )}
      </DialogFrame>
    </Dialog.Root>
  );
}
