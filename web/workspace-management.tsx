import { WorkspaceDirectorySettings } from "./workspace-directory.tsx";
import { WorkspaceSsoSettings } from "./workspace-sso.tsx";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Banner } from "@cloudflare/kumo/components/banner";
import type { WorkspaceDetails } from "../src/workspace-inputs.ts";
import type { RequestFn } from "./model.ts";

/** Renames the selected company workspace. */
export function WorkspaceRename({
  request,
  renamed,
}: {
  request: RequestFn;
  renamed: () => void;
}) {
  const [saved, setSaved] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    void request<WorkspaceDetails>("/api/workspace")
      .then((workspace) => {
        setSaved(workspace.name);
        setName(workspace.name);
      })
      .catch((cause) => setError(cause.message));
  }, [request]);
  useEffect(load, [load]);
  return (
    <form
      className="workspace-rename"
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        void request("/api/workspace", "PUT", { name: name.trim() })
          .then(() => {
            setSaved(name.trim());
            renamed();
          })
          .catch((cause) => setError(cause.message))
          .finally(() => setBusy(false));
      }}
    >
      {error ? <Banner variant="error">{error}</Banner> : null}
      {error && !saved && (
        <Button type="button" variant="secondary" onClick={load}>
          Try again
        </Button>
      )}
      <div className="field-row">
        <Input
          label="Workspace name"
          value={name}
          onValueChange={setName}
          maxLength={100}
          required
          disabled={busy || !saved}
        />
      </div>
      <Button
        type="submit"
        disabled={busy || !name.trim() || name.trim() === saved}
      >
        Save name
      </Button>
    </form>
  );
}

/** Company sign-in, directory sync and session controls. */
export function WorkspaceSecurity({ request }: { request: RequestFn }) {
  const [details, setDetails] = useState<WorkspaceDetails>();
  const [revoked, setRevoked] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setDetails(await request<WorkspaceDetails>("/api/workspace"));
  }, [request]);
  const start = useCallback(() => {
    setError("");
    void load().catch((cause) => setError(cause.message));
  }, [load]);
  useEffect(start, [start]);
  if (revoked)
    return <p role="status">Sign out and sign in again to continue.</p>;
  if (!details)
    return error ? (
      <>
        <Banner variant="error">{error}</Banner>
        <Button variant="secondary" onClick={start}>
          Try again
        </Button>
      </>
    ) : (
      <p role="status">Loading…</p>
    );
  return (
    <div className="workspace-security">
      <WorkspaceSsoSettings
        request={request}
        directoryEnabled={details.directoryEnabled}
        onSessionsRevoked={() => setRevoked(true)}
      />
      <WorkspaceDirectorySettings request={request} changed={load} />
    </div>
  );
}
