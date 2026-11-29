"use client";
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { permissionLabels } from "../src/customer-permissions.ts";
import { DialogFrame } from "./ui.tsx";
import { date, type RequestFn } from "./model.ts";

export function OAuthConsent({
  name,
  callback,
  permissions,
  ticket,
  csrf,
  prepaid,
}: {
  name: string;
  callback: string;
  permissions: string[];
  ticket: string;
  csrf: string;
  prepaid: boolean;
}) {
  return (
    <main className="connection-page">
      <h1>Connect your agent</h1>
      <p>
        <strong>{name}</strong> requests access to your Lux account.
      </p>
      <p>
        The application supplied this name. Its callback is{" "}
        <strong>{callback}</strong>.
      </p>
      <ul>
        {permissions.map((permission) => (
          <li key={permission}>{permission}</li>
        ))}
      </ul>
      <p>
        Runs use{" "}
        {prepaid ? "your prepaid credits" : "your selected provider key"} and
        Lux account limits. You can disconnect this application in Settings. The
        connection expires after 90 days.
      </p>
      <form action="/oauth/consent" method="post">
        <input type="hidden" name="ticket" value={ticket} />
        <input type="hidden" name="csrf" value={csrf} />
        <div className="connection-actions">
          <Button
            type="submit"
            name="decision"
            value="deny"
            variant="secondary"
          >
            Cancel
          </Button>
          <Button type="submit" name="decision" value="allow">
            Connect
          </Button>
        </div>
      </form>
    </main>
  );
}
type Connection = {
  id: string;
  name: string;
  redirect_uri: string;
  scopes: string[];
  expires_at: string;
  revoked_at: string | null;
};
export function AgentConnectionDialog({
  request,
  close,
  prepaid,
}: {
  request: RequestFn;
  close: () => void;
  prepaid: boolean;
}) {
  const [connections, setConnections] = useState<Connection[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [copied, setCopied] = useState(false);
  const [url, setUrl] = useState("");
  useEffect(() => {
    let active = true;
    setUrl(`${window.location.origin}/mcp`);
    request<Connection[]>("/api/connections")
      .then((rows) => {
        if (active) setConnections(rows);
      })
      .catch(() => {
        if (active)
          setError(
            "Could not load connections. Close this page and try again.",
          );
      });
    return () => {
      active = false;
    };
  }, [request]);
  const disconnect = async (id: string) => {
    setBusy(id);
    setError("");
    try {
      await request(`/api/connections/${id}`, "DELETE");
      setConnections((rows) =>
        rows?.map((row) =>
          row.id === id
            ? { ...row, revoked_at: new Date().toISOString() }
            : row,
        ),
      );
    } catch {
      setError("Could not disconnect the application. Try again.");
    } finally {
      setBusy("");
    }
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame
        id="agent-connections"
        title="Connect your agent"
        onClose={close}
      >
        <ol>
          <li>Add a remote MCP server in your agent application.</li>
          <li>Use the address below and select OAuth sign-in.</li>
          <li>Sign in to Lux and approve the requested access.</li>
        </ol>
        <Input label="Lux MCP address" value={url} readOnly />
        <Button
          variant="secondary"
          onClick={() => {
            void navigator.clipboard
              .writeText(url)
              .then(() => setCopied(true))
              .catch(() => setError("Select and copy the address above."));
          }}
        >
          {copied ? "Copied" : "Copy address"}
        </Button>
        <p>
          After connection, ask your agent to use Lux.{" "}
          {prepaid
            ? "Add credits in Billing and credits before a run can start."
            : "Your provider key must be saved before a run can start."}{" "}
          Target account passwords are separate from your Lux sign-in.
        </p>
        <h2>Connected applications</h2>
        {connections === undefined && !error ? (
          <p>Loading connections…</p>
        ) : null}
        {connections?.length === 0 ? (
          <p>No agent applications are connected.</p>
        ) : null}
        {connections?.map((connection) => (
          <section className="connection-record" key={connection.id}>
            <h3>{connection.name}</h3>
            <p>{new URL(connection.redirect_uri).origin}</p>
            <p>
              {connection.scopes
                .map(
                  (scope) =>
                    permissionLabels[scope as keyof typeof permissionLabels],
                )
                .join("; ")}
            </p>
            {connection.revoked_at ? (
              <p>Disconnected</p>
            ) : (
              <>
                <p>Expires {date(connection.expires_at)}</p>
                <Button
                  variant="secondary-destructive"
                  disabled={!!busy}
                  onClick={() => void disconnect(connection.id)}
                >
                  Disconnect
                </Button>
              </>
            )}
          </section>
        ))}
        <p>
          Disconnect prevents new API calls. Runs already started continue
          within their limits. Stop those runs from the Runs page if required.
        </p>
        {error ? (
          <p role="alert" className="form-error">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}
