"use client";
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import {
  IconWindowPointerOutline18 as AppIcon,
  IconFiles2Outline18 as FilesIcon,
  IconHalfDottedCirclePlayOutline18 as RunIcon,
  IconSlidersOutline18 as AccessIcon,
  IconClipboardOutline18 as CopyIcon,
  IconCheckOutline18 as CheckIcon,
} from "nucleo-ui-essential-outline-18";
import { permissionLabels } from "../src/customer-permissions.ts";
import { ControlTooltip, DialogFrame } from "./ui.tsx";
import { date, type RequestFn } from "./model.ts";

type ConsentPermission = {
  id: string;
  title: string;
  detail?: string;
  icon: typeof FilesIcon;
};

function consentPermissions(scopes: string[]): ConsentPermission[] {
  const selected = new Set(scopes);
  const groups: ConsentPermission[] = [];
  const read = selected.has("read");
  const write = selected.has("write");
  if (read || write) {
    groups.push({
      id: "workspace",
      title:
        read && write
          ? "Read and edit workspace data"
          : read
            ? permissionLabels.read
            : permissionLabels.write,
      detail:
        read && write
          ? `${permissionLabels.read}. ${permissionLabels.write}.`
          : undefined,
      icon: FilesIcon,
    });
  }
  if (selected.has("run"))
    groups.push({ id: "run", title: permissionLabels.run, icon: RunIcon });
  const credentials = selected.has("credentials");
  const cleanup = selected.has("cleanup");
  if (credentials || cleanup) {
    groups.push({
      id: "access",
      title:
        credentials && cleanup
          ? "Manage credentials and delete data"
          : credentials
            ? permissionLabels.credentials
            : "Delete data and clean up tests",
      detail:
        credentials && cleanup
          ? "Manage repository access, clean up tests, delete projects and agents, and set evidence retention."
          : cleanup
            ? `${permissionLabels.cleanup}.`
            : undefined,
      icon: AccessIcon,
    });
  }
  for (const scope of selected) {
    if (["read", "write", "run", "credentials", "cleanup"].includes(scope))
      continue;
    groups.push({
      id: scope,
      title: permissionLabels[scope as keyof typeof permissionLabels] || scope,
      icon: FilesIcon,
    });
  }
  return groups;
}

export function OAuthConsent({
  name,
  callback,
  scopes,
  ticket,
  csrf,
  prepaid,
}: {
  name: string;
  callback: string;
  scopes: string[];
  ticket: string;
  csrf: string;
  prepaid: boolean;
}) {
  return (
    <main className="consent-screen">
      <section className="consent-panel" aria-labelledby="consent-title">
        <header className="consent-header">
          <div className="consent-relationship" aria-hidden="true">
            <div className="consent-app-tile">
              <AppIcon strokeWidth={1} />
            </div>
            <div className="consent-connection-line">
              <span />
              <span />
            </div>
            <div className="consent-lux-tile">
              <img src="/logo.png" width={34} height={26} alt="" />
            </div>
          </div>
          <h1 id="consent-title">Connect {name} to Lux</h1>
        </header>
        <section
          className="consent-permissions"
          aria-labelledby="consent-permissions-title"
        >
          <h3 id="consent-permissions-title">Requested access</h3>
          <ul>
            {consentPermissions(scopes).map(
              ({ id, title, detail, icon: Icon }) => (
                <li key={id}>
                  <Icon
                    className="consent-permission-icon"
                    strokeWidth={1}
                    aria-hidden="true"
                  />
                  <div>
                    <p className="consent-permission-title">{title}</p>
                    {detail ? (
                      <p className="consent-permission-detail">{detail}</p>
                    ) : null}
                  </div>
                </li>
              ),
            )}
          </ul>
        </section>
        {scopes.includes("run") ? (
          <aside className="consent-spending" aria-label="Run costs">
            <p>
              Runs use{" "}
              {prepaid ? "your prepaid credits" : "your selected provider key"}.
            </p>
            <p>Lux account limits apply.</p>
          </aside>
        ) : null}
        <form action="/oauth/consent" method="post">
          <input type="hidden" name="ticket" value={ticket} />
          <input type="hidden" name="csrf" value={csrf} />
          <div className="consent-actions">
            <Button
              className="consent-allow"
              type="submit"
              name="decision"
              value="allow"
            >
              Connect
            </Button>
            <Button
              className="consent-cancel"
              type="submit"
              name="decision"
              value="deny"
              variant="ghost"
            >
              Cancel
            </Button>
          </div>
        </form>
        <footer className="consent-footer">
          <p className="consent-return-address">
            Returns to <span>{callback}</span>
          </p>
          <p className="consent-duration">
            Access expires after 90 days. Disconnect in Settings.
          </p>
        </footer>
      </section>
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
}: {
  request: RequestFn;
  close: () => void;
}) {
  const [connections, setConnections] = useState<Connection[]>();
  const [loadError, setLoadError] = useState("");
  const [copyError, setCopyError] = useState("");
  const [disconnectError, setDisconnectError] = useState<{
    id: string;
    message: string;
  }>();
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
          setLoadError(
            "Could not load connections. Close this dialog and try again.",
          );
      });
    return () => {
      active = false;
    };
  }, [request]);
  const copyAddress = async () => {
    setCopyError("");
    setCopied(false);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopyError("Select and copy the address above.");
    }
  };
  const disconnect = async (id: string) => {
    setBusy(id);
    setDisconnectError(undefined);
    try {
      await request(`/api/connections/${id}`, "DELETE");
      setConnections((rows) =>
        rows?.map((row) =>
          row.id === id
            ? { ...row, revoked_at: new Date().toISOString() }
            : row,
        ),
      );
      document
        .querySelector<HTMLButtonElement>(
          "#agent-connections .dialog-heading button",
        )
        ?.focus();
    } catch {
      setDisconnectError({
        id,
        message: "Could not disconnect the application. Try again.",
      });
    } finally {
      setBusy("");
    }
  };
  const copyLabel = copied ? "Copied" : "Copy address";
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame id="agent-connections" title="Agent access" onClose={close}>
        <section
          className="connection-setup"
          aria-labelledby="connection-setup-title"
        >
          <h2 id="connection-setup-title">Connect an agent</h2>
          <p className="connection-help">
            Add a remote MCP server in your agent app. Choose OAuth, then sign
            in to Lux and approve access.
          </p>
          <div className="connection-address" data-copied={copied || undefined}>
            <Input
              id="agent-mcp-address"
              label="Lux MCP address"
              value={url}
              readOnly
              aria-describedby={copyError ? "connection-copy-error" : undefined}
            />
            <div className="connection-copy-control">
              <span role="status" className="connection-copy-status">
                {copied ? "Copied" : ""}
              </span>
              <ControlTooltip label={copyLabel}>
                <Button
                  variant="ghost"
                  shape="square"
                  aria-label={copyLabel}
                  onClick={() => void copyAddress()}
                >
                  {copied ? (
                    <CheckIcon strokeWidth={1} aria-hidden="true" />
                  ) : (
                    <CopyIcon strokeWidth={1} aria-hidden="true" />
                  )}
                </Button>
              </ControlTooltip>
            </div>
          </div>
          {copyError ? (
            <p id="connection-copy-error" role="alert" className="form-error">
              {copyError}
            </p>
          ) : null}
        </section>
        <section
          className="connection-applications"
          aria-labelledby="connection-applications-title"
        >
          <h2 id="connection-applications-title">Connected applications</h2>
          {connections === undefined && !loadError ? (
            <p className="connection-help">Loading connections…</p>
          ) : null}
          {loadError ? (
            <p role="alert" className="form-error">
              {loadError}
            </p>
          ) : null}
          {connections?.length === 0 ? (
            <p className="connection-help">
              No agent applications are connected.
            </p>
          ) : null}
          {connections?.map((connection) => (
            <section
              className="connection-record"
              key={connection.id}
              aria-labelledby={`connection-${connection.id}`}
            >
              <div className="connection-record-heading">
                <div className="connection-identity">
                  <h3 id={`connection-${connection.id}`}>{connection.name}</h3>
                  <p className="connection-meta">
                    {new URL(connection.redirect_uri).origin}
                  </p>
                  <p className="connection-meta" role="status">
                    {connection.revoked_at
                      ? "Disconnected"
                      : `Expires ${date(connection.expires_at)}`}
                  </p>
                </div>
                {!connection.revoked_at ? (
                  <Button
                    variant="secondary-destructive"
                    disabled={!!busy}
                    onClick={() => void disconnect(connection.id)}
                  >
                    Disconnect
                  </Button>
                ) : null}
              </div>
              <ul className="connection-permissions">
                {connection.scopes.map((scope) => (
                  <li key={scope}>
                    {permissionLabels[scope as keyof typeof permissionLabels] ||
                      scope}
                  </li>
                ))}
              </ul>
              {disconnectError?.id === connection.id ? (
                <p role="alert" className="form-error">
                  {disconnectError.message}
                </p>
              ) : null}
            </section>
          ))}
          <p className="connection-consequence">
            Disconnecting blocks new API calls. Existing runs continue; stop
            them from Runs.
          </p>
        </section>
      </DialogFrame>
    </Dialog.Root>
  );
}
