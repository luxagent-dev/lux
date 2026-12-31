import { ConfirmAction } from "./confirmation.tsx";
import { ReadError, useRead } from "./read-error.tsx";
import { useCallback, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Banner } from "@cloudflare/kumo/components/banner";
import { SettingsSurface } from "./ui.tsx";
import { TokenDialog } from "./token-dialog.tsx";
import type { RequestFn } from "./model.ts";
import type {
  ServiceAccountSummary,
  ServiceTokenSummary,
} from "../src/service-account-inputs.ts";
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
  const [accounts, setAccounts] = useState<ServiceAccountSummary[]>();
  const [toRotate, setToRotate] = useState<Record<string, number>>({});
  const [editing, setEditing] = useState<ServiceAccountSummary | "new">();
  const [tokens, setTokens] = useState<ServiceAccountSummary>();
  const [name, setName] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("operator");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const { accounts, tokens } = await request<{
      accounts: ServiceAccountSummary[];
      tokens: ServiceTokenSummary[];
    }>("/api/workspace/service-accounts");
    const counts: Record<string, number> = {};
    for (const token of tokens) {
      if (
        token.stopped ||
        token.creators.some((person) => !person.administrator)
      )
        counts[token.serviceAccountId] =
          (counts[token.serviceAccountId] ?? 0) + 1;
    }
    setAccounts(accounts);
    setToRotate(counts);
  }, [request]);
  const readError = useRead(load);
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
  if (!accounts)
    return (
      <SettingsSurface
        id="service-accounts-dialog"
        title="Service accounts"
        close={close}
      >
        {readError ? (
          <ReadError {...readError} />
        ) : (
          <p role="status">Loading service accounts…</p>
        )}
      </SettingsSurface>
    );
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
    <SettingsSurface
      id="service-accounts-dialog"
      title="Service accounts"
      close={close}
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
                {!account.revokedAt && toRotate[account.id]
                  ? ` · ${toRotate[account.id]} ${toRotate[account.id] === 1 ? "token" : "tokens"} to rotate`
                  : null}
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
                <ConfirmAction
                  destructive
                  title={`Revoke access for ${account.name}?`}
                  description={`Its tokens will stop working and it won’t be able to start new runs.`}
                  action="Revoke access"
                  onConfirm={() => {
                    void act(async () => {
                      await request(
                        `/api/workspace/service-accounts/${account.id}`,
                        "DELETE",
                      );
                      await load();
                    });
                  }}
                >
                  {(ask) => (
                    <Button disabled={busy} type="button" onClick={ask}>
                      Revoke
                    </Button>
                  )}
                </ConfirmAction>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </SettingsSurface>
  );
}
