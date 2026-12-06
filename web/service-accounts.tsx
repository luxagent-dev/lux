import { useCallback, useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Banner } from "@cloudflare/kumo/components/banner";
import { DialogFrame } from "./ui.tsx";
import { TokenDialog } from "./token-dialog.tsx";
import type { RequestFn } from "./model.ts";
import type { ServiceAccountSummary } from "../src/service-account-inputs.ts";
import {
  workspaceRoleLabels,
  rolePermissions,
} from "../src/workspace-roles.ts";
import type { WorkspaceRole } from "../src/workspace-roles.ts";

export function ServiceAccountsDialog({
  request,
  close,
}: {
  request: RequestFn;
  close: () => void;
}) {
  const [accounts, setAccounts] = useState<ServiceAccountSummary[]>([]);
  const [editing, setEditing] = useState<ServiceAccountSummary | "new">();
  const [tokens, setTokens] = useState<ServiceAccountSummary>();
  const [name, setName] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("operator");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(
    async () =>
      setAccounts(
        (
          await request<{ accounts: ServiceAccountSummary[] }>(
            "/api/workspace/service-accounts",
          )
        ).accounts,
      ),
    [request],
  );
  useEffect(() => {
    void load().catch((cause) =>
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not load service accounts.",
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
        cause instanceof Error
          ? cause.message
          : "Could not update service account.",
      );
    } finally {
      setBusy(false);
    }
  };
  if (tokens)
    return (
      <TokenDialog
        request={request}
        close={() => {
          setTokens(undefined);
          void load();
        }}
        title={`${tokens.name} tokens`}
        tokenPath={`/api/workspace/service-accounts/${tokens.id}/tokens`}
        allowedScopes={rolePermissions[tokens.role as WorkspaceRole]}
        supportsRotation
      />
    );
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame
        id="service-accounts-dialog"
        title="Service accounts"
        onClose={close}
        wide
      >
        {error ? <Banner variant="error">{error}</Banner> : null}
        {editing ? (
          <form
            className="workspace-management"
            onSubmit={(event) => {
              event.preventDefault();
              void act(async () => {
                await request(
                  editing === "new"
                    ? "/api/workspace/service-accounts"
                    : `/api/workspace/service-accounts/${editing.id}`,
                  editing === "new" ? "POST" : "PATCH",
                  { name, role },
                );
                setEditing(undefined);
                await load();
              });
            }}
          >
            <Input
              label="Service account name"
              value={name}
              onValueChange={setName}
              maxLength={100}
              required
              disabled={busy}
            />
            <Select
              label="Service account role"
              value={role}
              onValueChange={(value) => setRole(value as WorkspaceRole)}
              items={workspaceRoleLabels}
              disabled={busy}
            />
            <div className="actions">
              <Button type="submit" disabled={busy}>
                Save service account
              </Button>
              <Button disabled={busy} onClick={() => setEditing(undefined)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <Button
            onClick={() => {
              setName("");
              setRole("operator");
              setEditing("new");
            }}
          >
            New service account
          </Button>
        )}
        <ul className="record-list service-account-list">
          {accounts.map((account) => (
            <li key={account.id} className="record-row">
              <div>
                <strong>{account.name}</strong>
                <p>
                  {account.revokedAt
                    ? "Revoked"
                    : workspaceRoleLabels[account.role as WorkspaceRole]}
                </p>
              </div>
              {!account.revokedAt ? (
                <div className="actions">
                  <Button disabled={busy} onClick={() => setTokens(account)}>
                    Tokens
                  </Button>
                  <Button
                    disabled={busy}
                    onClick={() => {
                      setName(account.name);
                      setRole(account.role as WorkspaceRole);
                      setEditing(account);
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Revoke ${account.name}? Its tokens and future automated starts will be denied.`,
                        )
                      )
                        void act(async () => {
                          await request(
                            `/api/workspace/service-accounts/${account.id}`,
                            "DELETE",
                          );
                          await load();
                        });
                    }}
                  >
                    Revoke
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      </DialogFrame>
    </Dialog.Root>
  );
}
