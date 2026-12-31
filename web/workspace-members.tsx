import { SearchField } from "./uiarc/search-field/search-field";
import { ReadError, useRead } from "./read-error.tsx";
import { dashboardHash, replaceAddress } from "./address.ts";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import {
  workspaceRoleLabels,
  workspaceRoles,
  type WorkspaceRole,
} from "../src/workspace-roles.ts";
import type { WorkspaceDetails } from "../src/workspace-inputs.ts";
import type {
  ServiceAccountSummary,
  ServiceTokenSummary,
} from "../src/service-account-inputs.ts";
import type { ConnectorView } from "../src/connector-inputs.ts";
import { date, type RequestFn } from "./model.ts";
import {
  MailIcon,
  MoreIcon,
  PlusIcon,
  TrashIcon,
  UserPlusIcon,
} from "./icons.tsx";
import { ControlTooltip, DialogFrame, focusAfterKey } from "./ui.tsx";

export const workspaceRoleDescriptions: Record<WorkspaceRole, string> = {
  admin: "Everything, including members, security and billing",
  operator: "Create and run agents, manage projects and clean up runs",
  viewer: "See agents, runs and findings",
  billing: "Billing and usage only",
};

export function RoleSelect({
  value,
  onChange,
  label,
  disabled,
  hideLabel,
}: {
  value: WorkspaceRole;
  onChange: (role: WorkspaceRole) => void;
  label: string;
  disabled?: boolean;
  hideLabel?: boolean;
}) {
  return (
    <Select
      className="role-select"
      aria-label={hideLabel ? label : undefined}
      label={hideLabel ? undefined : label}
      value={value}
      disabled={disabled}
      onValueChange={(next) => onChange(next as WorkspaceRole)}
      renderValue={(next: WorkspaceRole) => workspaceRoleLabels[next]}
      items={workspaceRoleLabels}
    >
      {workspaceRoles.map((role) => (
        <Select.Option key={role} value={role}>
          <span className="role-option">
            <span>{workspaceRoleLabels[role]}</span>
            <small>{workspaceRoleDescriptions[role]}</small>
          </span>
        </Select.Option>
      ))}
    </Select>
  );
}

export type CreatedInvitation = {
  email: string;
  inviteUrl: string;
  emailed: boolean;
};

export function invitationsTitle(invitations: CreatedInvitation[]) {
  if (!invitations.every((invitation) => invitation.emailed))
    return "Share invitation links";
  return invitations.length > 1 ? "Invitations sent" : "Invitation sent";
}

function CopyLink({ url, email }: { url: string; email: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  if (state === "failed")
    return (
      <Input
        label={`Invitation link for ${email}`}
        value={url}
        readOnly
        onFocus={(event) => event.currentTarget.select()}
      />
    );
  return (
    <Button
      variant="secondary"
      aria-label={`Copy link for ${email}`}
      onClick={() =>
        void navigator.clipboard
          .writeText(url)
          .then(() => setState("copied"))
          .catch(() => setState("failed"))
      }
    >
      {state === "copied" ? "Copied" : "Copy link"}
    </Button>
  );
}

export const accountNeeded =
  "Only people with an account on this server can join. The server owner can invite anyone else.";

/** What happened to new invitations, with each link to copy if needed. */
export function InvitationLinks({
  invitations,
  needsAccount,
}: {
  invitations: CreatedInvitation[];
  /** Whether people without an account can't use these links. */
  needsAccount: boolean;
}) {
  const sent = invitations.filter((invitation) => invitation.emailed).length;
  return (
    <>
      <p className="invitation-result">
        {sent === invitations.length
          ? `Lux emailed ${sent > 1 ? "each person" : "them"} a link to join. You can also copy it.`
          : sent
            ? "Lux couldn’t email everyone. Send those people their link."
            : "Send each person their link. They sign in with that email address to join."}
        {needsAccount ? ` ${accountNeeded}` : null}
      </p>
      <ul className="invitation-links" aria-label="Invitation links">
        {invitations.map((invitation) => (
          <li key={invitation.email}>
            <span className="invitation-email">
              <span>{invitation.email}</span>
              {sent && !invitation.emailed ? <small>Not emailed</small> : null}
            </span>
            <CopyLink url={invitation.inviteUrl} email={invitation.email} />
          </li>
        ))}
      </ul>
    </>
  );
}

type InviteRow = { id: string; email: string; role: WorkspaceRole };
const blankRow = (): InviteRow => ({
  id: crypto.randomUUID(),
  email: "",
  role: "operator",
});

/** Email and role rows that create one invitation each. */
export function InviteForm({
  request,
  workspaceName,
  emails,
  needsAccount,
  onCreated,
  onPartial,
  secondary,
}: {
  request: RequestFn;
  workspaceName: string;
  /** Whether Lux can email invitations. */
  emails: boolean;
  /** Whether people without an account can't use these links. */
  needsAccount: boolean;
  onCreated: (invitations: CreatedInvitation[]) => void;
  onPartial?: () => void;
  secondary?: ReactNode;
}) {
  const [completed, setCompleted] = useState<CreatedInvitation[]>([]);
  const [rows, setRows] = useState<InviteRow[]>(() => [blankRow()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const addButton = useRef<HTMLButtonElement>(null);
  const filled = rows.filter((row) => row.email.trim());
  const update = (id: string, change: Partial<InviteRow>) =>
    setRows((current) =>
      current.map((row) => (row.id === id ? { ...row, ...change } : row)),
    );
  return (
    <form
      className="invite-form"
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !filled.length) return;
        setBusy(true);
        const created: CreatedInvitation[] = [];
        void (async () => {
          try {
            for (const row of filled) {
              const result = await request<{
                inviteUrl: string;
                emailed: boolean;
              }>("/api/workspace/invitations", "POST", {
                email: row.email.trim(),
                role: row.role,
              });
              created.push({
                email: row.email.trim().toLowerCase(),
                inviteUrl: result.inviteUrl,
                emailed: result.emailed,
              });
            }
            onCreated([...completed, ...created]);
          } catch (cause) {
            // Requests run in order. Leave the failed row and every row
            // after it editable, and never submit the successful ones again.
            if (created.length) {
              setRows(filled.slice(created.length));
              setCompleted([...completed, ...created]);
              onPartial?.();
            }
            setError(
              cause instanceof Error
                ? cause.message
                : "Could not create the invitation.",
            );
          } finally {
            setBusy(false);
          }
        })();
      }}
    >
      {completed.length ? (
        <div>
          <InvitationLinks
            invitations={completed}
            needsAccount={needsAccount}
          />
        </div>
      ) : null}
      {error ? (
        <Banner
          variant="error"
          title={completed.length ? "Invitations still to send" : undefined}
          description={error}
        />
      ) : null}
      <div className="invite-rows">
        {rows.map((row, index) => (
          <div className="invite-row" key={row.id}>
            <Input
              aria-label={`Email ${index + 1}`}
              type="email"
              placeholder="name@company.com"
              autoComplete="off"
              value={row.email}
              disabled={busy}
              onValueChange={(email) => update(row.id, { email })}
              required={index === 0}
            />
            <RoleSelect
              hideLabel
              label={`Role for email ${index + 1}`}
              value={row.role}
              disabled={busy}
              onChange={(role) => update(row.id, { role })}
            />
            {rows.length > 1 ? (
              <ControlTooltip label="Remove">
                <Button
                  variant="ghost"
                  shape="square"
                  icon={<TrashIcon />}
                  aria-label={`Remove email ${index + 1}`}
                  disabled={busy}
                  onClick={() => {
                    // With 20 rows, the button to add one comes back first.
                    flushSync(() =>
                      setRows((current) =>
                        current.filter((r) => r.id !== row.id),
                      ),
                    );
                    focusAfterKey(addButton.current);
                  }}
                />
              </ControlTooltip>
            ) : null}
          </div>
        ))}
      </div>
      {rows.length < 20 ? (
        <Button
          ref={addButton}
          variant="ghost"
          className="invite-add"
          icon={<PlusIcon />}
          disabled={busy}
          onClick={() => setRows((current) => [...current, blankRow()])}
        >
          Add another
        </Button>
      ) : null}
      <p className="invite-note">
        {emails
          ? `Lux emails each person a link to join ${workspaceName}.`
          : `Lux gives you a link for each person to join ${workspaceName}.`}{" "}
        Links work for 7 days.
        {needsAccount ? ` ${accountNeeded}` : null}
      </p>
      <div className="invite-actions">
        {secondary}
        <Button
          type="submit"
          className="primary-action"
          disabled={busy || !filled.length}
        >
          {emails
            ? filled.length > 1
              ? `Send ${filled.length} invitations`
              : "Send invitation"
            : filled.length > 1
              ? `Create ${filled.length} invitation links`
              : "Create invitation link"}
        </Button>
      </div>
    </form>
  );
}

function InviteDialog({
  request,
  workspaceName,
  emails,
  needsAccount,
  close,
  changed,
}: {
  request: RequestFn;
  workspaceName: string;
  emails: boolean;
  needsAccount: boolean;
  close: () => void;
  changed: () => void;
}) {
  const [created, setCreated] = useState<CreatedInvitation[]>([]);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame
        id="invite-dialog"
        title={created.length ? invitationsTitle(created) : "Invite people"}
        onClose={close}
        footer={
          created.length ? (
            <Button className="primary-action" onClick={close}>
              Done
            </Button>
          ) : undefined
        }
      >
        {created.length ? (
          <InvitationLinks invitations={created} needsAccount={needsAccount} />
        ) : (
          <InviteForm
            request={request}
            workspaceName={workspaceName}
            emails={emails}
            onPartial={changed}
            needsAccount={needsAccount}
            onCreated={(next) => {
              setCreated(next);
              changed();
            }}
          />
        )}
      </DialogFrame>
    </Dialog.Root>
  );
}

function initials(email: string) {
  return email.trim().charAt(0).toUpperCase() || "?";
}

export function WorkspaceMembers({
  request,
  actor,
  confirmChoice,
}: {
  request: RequestFn;
  actor?: string;
  confirmChoice: (
    title: string,
    description: string,
    action: string,
    destructive?: boolean,
    details?: ReactNode | Promise<ReactNode>,
  ) => Promise<boolean>;
}) {
  const [details, setDetails] = useState<WorkspaceDetails>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [inviting, setInviting] = useState(
    () =>
      typeof location !== "undefined" && dashboardHash().endsWith("?invite"),
  );
  const [renewed, setRenewed] = useState<CreatedInvitation>();
  const load = useCallback(async () => {
    setDetails(await request<WorkspaceDetails>("/api/workspace"));
  }, [request]);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    if (dashboardHash().endsWith("?invite"))
      replaceAddress("#workspace/members");
    return () => {
      active.current = false;
    };
  }, []);
  const readError = useRead(load);
  const act = async (work: () => Promise<void | false>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if ((await work()) !== false) await load();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not update members.",
      );
    } finally {
      setBusy(false);
    }
  };
  // What happens to the tokens and connectors a member created, or nothing.
  const tokenNote = async (
    memberId: string,
    action: "remove" | "change-role",
  ) => {
    const signal = AbortSignal.timeout(10_000);
    const serviceTokens = async () => {
      const { accounts, tokens } = await request<{
        accounts: ServiceAccountSummary[];
        tokens: ServiceTokenSummary[];
      }>(
        "/api/workspace/service-accounts",
        "GET",
        undefined,
        undefined,
        signal,
      );
      return tokens
        .filter(
          (token) =>
            !token.stopped &&
            token.creators.some((person) => person.memberId === memberId),
        )
        .map((token) => ({
          id: token.id,
          name: token.name,
          detail: accounts.find(
            (account) => account.id === token.serviceAccountId,
          )?.name,
          stops: token.scopes.includes("admin"),
        }));
    };
    const privateConnectors = async () => {
      const connectors = await request<ConnectorView[]>(
        "/api/workspace/connectors",
        "GET",
        undefined,
        undefined,
        signal,
      );
      return connectors
        .filter(
          (connector) =>
            !connector.revokedAt &&
            connector.tokenCreatedBy?.memberId === memberId,
        )
        .map((connector) => ({
          id: connector.id,
          name: connector.name,
          detail: "Private connector",
          stops: false,
        }));
    };
    const results = await Promise.allSettled([
      serviceTokens(),
      privateConnectors(),
    ]);
    const warnOnRemoval =
      action === "remove" &&
      results.some((result) => result.status === "rejected");
    const items = results.flatMap((result) =>
      result.status === "fulfilled" ? result.value : [],
    );
    if (
      !warnOnRemoval &&
      (!items.length ||
        (action === "change-role" && !items.some((item) => item.stops)))
    )
      return null;
    const groups = [true, false].map((stops) => {
      const group = items.filter((item) => item.stops === stops);
      const heading = stops ? "Will stop working" : "Will keep working";
      return group.length ? (
        <section
          className="member-token-group"
          key={heading}
          aria-label={heading}
        >
          <h3>{heading}</h3>
          <ul className="record-list member-tokens">
            {group.map((item) => (
              <li key={item.id}>
                <span>{item.name}</span>
                <span>{item.detail}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null;
    });
    return (
      <>
        {warnOnRemoval ? (
          <p role="alert">Lux couldn’t check all tokens and connectors.</p>
        ) : null}
        {groups}
      </>
    );
  };
  if (!details)
    return (
      <div className="workspace-members">
        <h1 id="workspace-settings-title">Members</h1>
        {readError ? (
          <ReadError {...readError} />
        ) : (
          <p role="status">Loading members…</p>
        )}
      </div>
    );
  const admin = details.role === "admin";
  const manual = admin && !details.directoryEnabled;
  const canTransfer = details.ownerActor === actor || !details.ownerActive;
  const term = query.trim().toLowerCase();
  const members = details.members.filter(
    (member) =>
      !term || (member.email || member.actor).toLowerCase().includes(term),
  );
  return (
    <div className="workspace-members" aria-busy={busy}>
      <div className="settings-heading-row">
        <h1 id="workspace-settings-title">Members</h1>
        {manual ? (
          <Button
            className="primary-action"
            icon={<UserPlusIcon />}
            onClick={() => setInviting(true)}
          >
            Invite people
          </Button>
        ) : null}
      </div>
      {details.members.length > 5 ? (
        <div className="people-filter">
          <h2 className="settings-subheading">
            Members <span>{details.members.length}</span>
          </h2>
          <SearchField
            label="Search members"
            placeholder="Search by email"
            value={query}
            onValueChange={setQuery}
          />
        </div>
      ) : null}
      {error ? <Banner variant="error">{error}</Banner> : null}
      {admin && details.directoryEnabled ? (
        <p className="hint">
          Your company directory manages members and roles.
        </p>
      ) : null}
      <ul className="member-list" aria-label="Members">
        {members.map((member) => {
          const label = member.email || member.actor;
          const owner = member.actor === details.ownerActor;
          return (
            <li key={member.id} className="member-row">
              <span className="member-avatar" aria-hidden="true">
                {initials(label)}
              </span>
              <span className="member-name">
                <span>
                  {label}
                  {member.actor === actor ? (
                    <span className="member-you"> (you)</span>
                  ) : null}
                </span>
              </span>
              <span className="member-role">
                {owner ? (
                  "Owner"
                ) : manual ? (
                  <RoleSelect
                    hideLabel
                    label={`Role for ${label}`}
                    value={member.role as WorkspaceRole}
                    disabled={busy}
                    onChange={(role) =>
                      void act(async () => {
                        const note =
                          member.role === "admin" && role !== "admin"
                            ? await tokenNote(member.id, "change-role")
                            : "";
                        if (!active.current) return false;
                        if (
                          note &&
                          !(await confirmChoice(
                            `Change ${label} to ${workspaceRoleLabels[role]}?`,
                            "",
                            "Change role",
                            false,
                            note,
                          ))
                        )
                          return false;
                        await request(
                          `/api/workspace/members/${member.id}`,
                          "PATCH",
                          { role },
                        );
                      })
                    }
                  />
                ) : (
                  workspaceRoleLabels[member.role as WorkspaceRole]
                )}
              </span>
              <span className="member-actions">
                {admin && !owner ? (
                  <DropdownMenu>
                    <ControlTooltip label="Member actions" portal>
                      <DropdownMenu.Trigger
                        render={
                          <Button
                            variant="ghost"
                            shape="square"
                            icon={<MoreIcon />}
                            aria-label={`Actions for ${label}`}
                            disabled={busy}
                          />
                        }
                      />
                    </ControlTooltip>
                    <DropdownMenu.Content align="end">
                      {canTransfer && member.role === "admin" ? (
                        <DropdownMenu.Item
                          onClick={() =>
                            void confirmChoice(
                              `Make ${label} the owner?`,
                              "The owner can't be removed. You stay an administrator.",
                              "Make owner",
                            ).then((yes) => {
                              if (yes)
                                void act(() =>
                                  request("/api/workspace/transfer", "POST", {
                                    memberId: member.id,
                                  }),
                                );
                            })
                          }
                        >
                          Make owner
                        </DropdownMenu.Item>
                      ) : null}
                      {manual ? (
                        <DropdownMenu.Item
                          variant="danger"
                          onClick={() =>
                            void act(async () => {
                              const yes = await confirmChoice(
                                `Remove ${label}?`,
                                "They lose access to this workspace right away. Their runs and findings stay.",
                                "Remove",
                                true,
                                tokenNote(member.id, "remove"),
                              );
                              if (!yes) return false;
                              await request(
                                `/api/workspace/members/${member.id}`,
                                "DELETE",
                              );
                            })
                          }
                        >
                          Remove from workspace
                        </DropdownMenu.Item>
                      ) : null}
                    </DropdownMenu.Content>
                  </DropdownMenu>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
      {!members.length ? <p className="hint">No members match.</p> : null}
      {admin && details.invitations.length ? (
        <section aria-labelledby="pending-invitations">
          <h2 id="pending-invitations" className="settings-subheading">
            Pending invitations
          </h2>
          {renewed ? (
            <div className="invitation-renewed">
              <p>
                New invitation for {renewed.email}. The old link no longer
                works.
              </p>
              <InvitationLinks
                invitations={[renewed]}
                needsAccount={details.inviteesNeedAccount}
              />
            </div>
          ) : null}
          <ul className="member-list" aria-label="Pending invitations">
            {details.invitations.map((invite) => (
              <li key={invite.id} className="member-row">
                <span className="member-avatar pending" aria-hidden="true">
                  <MailIcon />
                </span>
                <span className="member-name">
                  <span>{invite.email}</span>
                  <small>
                    {invite.invitedBy ? `Invited by ${invite.invitedBy}. ` : ""}
                    Expires {date(invite.expiresAt)}
                  </small>
                </span>
                <span className="member-role">
                  {workspaceRoleLabels[invite.role as WorkspaceRole]}
                </span>
                <span className="member-actions">
                  <DropdownMenu>
                    <ControlTooltip label="Invitation actions" portal>
                      <DropdownMenu.Trigger
                        render={
                          <Button
                            variant="ghost"
                            shape="square"
                            icon={<MoreIcon />}
                            aria-label={`Actions for ${invite.email}`}
                            disabled={busy}
                          />
                        }
                      />
                    </ControlTooltip>
                    <DropdownMenu.Content align="end">
                      {manual ? (
                        <DropdownMenu.Item
                          onClick={() =>
                            void act(async () => {
                              const result = await request<{
                                inviteUrl: string;
                                emailed: boolean;
                              }>("/api/workspace/invitations", "POST", {
                                email: invite.email,
                                role: invite.role,
                              });
                              setRenewed({
                                email: invite.email,
                                inviteUrl: result.inviteUrl,
                                emailed: result.emailed,
                              });
                            })
                          }
                        >
                          {details.emailsInvitations
                            ? "Resend invitation"
                            : "Get a new link"}
                        </DropdownMenu.Item>
                      ) : null}
                      <DropdownMenu.Item
                        variant="danger"
                        onClick={async () => {
                          if (
                            !(await confirmChoice(
                              `Cancel the invitation for ${invite.email}?`,
                              "The invitation link will stop working.",
                              "Cancel invitation",
                              true,
                            ))
                          )
                            return;
                          void act(() =>
                            request(
                              `/api/workspace/invitations/${invite.id}`,
                              "DELETE",
                            ),
                          );
                        }}
                      >
                        Cancel invitation
                      </DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {inviting && manual ? (
        <InviteDialog
          request={request}
          workspaceName={details.name}
          emails={details.emailsInvitations}
          needsAccount={details.inviteesNeedAccount}
          close={() => setInviting(false)}
          changed={() => void load()}
        />
      ) : null}
    </div>
  );
}
