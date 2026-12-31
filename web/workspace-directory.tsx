import { ConfirmAction } from "./confirmation.tsx";
import { ReadError, useRead } from "./read-error.tsx";
import { useCallback, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Banner } from "@cloudflare/kumo/components/banner";
import { workspaceRoles, workspaceRoleLabels } from "../src/workspace-roles.ts";
import type { WorkspaceRole } from "../src/workspace-roles.ts";
import type { RequestFn } from "./model.ts";
type Status = {
  enabled: boolean;
  configured: boolean;
  roles: Record<string, WorkspaceRole>;
};
export function WorkspaceDirectorySettings({
  request,
  changed,
}: {
  request: RequestFn;
  changed: () => Promise<void>;
}) {
  const [status, setStatus] = useState<Status>();
  const [rows, setRows] = useState<
    { id: string; native: string; role: WorkspaceRole }[]
  >([]);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [offset, setOffset] = useState<number | null>(0);
  const [synced, setSynced] = useState<number>();
  const load = useCallback(
    (signal: AbortSignal) =>
      request<Status>("/api/workspace/directory").then((value) => {
        if (!signal.aborted) {
          setStatus(value);
          setRows(
            Object.entries(value.roles).map(([native, role]) => ({
              id: crypto.randomUUID(),
              native,
              role,
            })),
          );
        }
      }),
    [request],
  );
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
          : "Could not update directory sync.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="workspace-directory">
      <summary>Directory provisioning</summary>
      <div className="directory-content">
        {error ? <Banner variant="error">{error}</Banner> : null}
        {readError ? (
          <ReadError {...readError} />
        ) : status?.configured ? (
          <>
            <p>
              {status.enabled
                ? "Your company directory manages membership."
                : "Connect SCIM provisioning in Clerk before enabling directory sync."}
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void act(async () => {
                  if (
                    new Set(rows.map((row) => row.native)).size !== rows.length
                  )
                    throw Error("Map each identity provider role only once.");
                  const roles = Object.fromEntries(
                    rows.map((row) => [row.native, row.role]),
                  );
                  const result = await request<Status>(
                    "/api/workspace/directory",
                    "PUT",
                    { enabled: true, roles },
                  );
                  setStatus({ ...status, ...result });
                  setOffset(0);
                  await changed();
                });
              }}
            >
              {rows.map((row, index) => (
                <div className="directory-role" key={row.id}>
                  <Input
                    label={`Identity provider role ${index + 1}`}
                    required
                    pattern="org:[a-z0-9_-]{1,80}"
                    maxLength={84}
                    value={row.native}
                    onValueChange={(value) =>
                      setRows(
                        rows.map((item) =>
                          item.id === row.id
                            ? { ...item, native: value }
                            : item,
                        ),
                      )
                    }
                    disabled={busy}
                  />
                  <Select
                    label={`Lux role ${index + 1}`}
                    value={row.role}
                    items={workspaceRoleLabels}
                    onValueChange={(role) => {
                      if (workspaceRoles.includes(role as WorkspaceRole))
                        setRows(
                          rows.map((item) =>
                            item.id === row.id
                              ? { ...item, role: role as WorkspaceRole }
                              : item,
                          ),
                        );
                    }}
                    disabled={busy}
                  />
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      setRows(rows.filter((item) => item.id !== row.id))
                    }
                  >
                    Remove mapping {index + 1}
                  </Button>
                </div>
              ))}
              <div className="actions">
                <Button
                  type="button"
                  disabled={busy || rows.length >= 20}
                  onClick={() =>
                    setRows([
                      ...rows,
                      { id: crypto.randomUUID(), native: "", role: "viewer" },
                    ])
                  }
                >
                  Add role mapping
                </Button>
                <Button type="submit" disabled={busy}>
                  {status.enabled
                    ? "Save role mappings"
                    : "Enable directory sync"}
                </Button>
              </div>
            </form>
            {status.enabled ? (
              <>
                <ConfirmAction
                  destructive
                  title={`Stop directory sync?`}
                  description={`You can change memberships manually. Existing access grants will remain.`}
                  action="Stop sync"
                  onConfirm={() => {
                    void act(async () => {
                      await request("/api/workspace/directory", "PUT", {
                        enabled: false,
                        roles: status.roles,
                      });
                      setStatus({ ...status, enabled: false });
                      await changed();
                    });
                  }}
                >
                  {(ask) => (
                    <Button disabled={busy} type="button" onClick={ask}>
                      Stop directory sync
                    </Button>
                  )}
                </ConfirmAction>
                <Button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const result = await request<{
                        processed: number;
                        nextOffset: number | null;
                      }>("/api/workspace/directory/sync", "POST", {
                        offset: offset || 0,
                      });
                      setSynced(result.processed);
                      setOffset(result.nextOffset);
                      await changed();
                    })
                  }
                >
                  {offset ? "Import next members" : "Import directory members"}
                </Button>
                {synced !== undefined ? (
                  <p role="status">
                    Imported {synced} {synced === 1 ? "member" : "members"}.
                  </p>
                ) : null}
              </>
            ) : null}
          </>
        ) : (
          <p>
            {status
              ? "Connect company SSO first."
              : "Loading directory settings…"}
          </p>
        )}
      </div>
    </details>
  );
}
