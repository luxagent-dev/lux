"use client";
import { ConfirmAction } from "./confirmation.tsx";
import { SettingRoot } from "./ui";

import { ReadError, readFailure } from "./read-error.tsx";
import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";

import { Input, InputArea } from "@cloudflare/kumo/components/input";
import {
  AppIcon,
  FilesIcon,
  PlayIcon as RunIcon,
  SettingsIcon as AccessIcon,
} from "./icons.tsx";
import { permissionLabels } from "../src/customer-permissions.ts";
import { connectionSetupPrompt } from "../src/device-connection-inputs.ts";
import type { DeviceConnectionRequest } from "../src/device-connection-inputs.ts";
import { NativeSelect } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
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
  account,
  expiresInDays,
}: {
  name: string;
  callback: string;
  scopes: string[];
  ticket: string;
  csrf: string;
  prepaid: boolean;
  account: string;
  expiresInDays: number;
}) {
  return (
    <main className="consent-screen">
      <section className="consent-panel" aria-labelledby="consent-title">
        <header className="consent-header">
          <div className="consent-relationship" aria-hidden="true">
            <div className="consent-app-tile">
              <AppIcon />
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
          <p className="consent-account">
            Lux account: <strong>{account}</strong>
          </p>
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
              {prepaid
                ? "your selected provider key or Lux credits"
                : "your selected provider key"}
              .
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
            Access expires after {expiresInDays} days. Disconnect in Settings.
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
  device_name: string | null;
  mcp_verified_at: string | null;
  last_used_at: string | null;
};
type SetupState =
  | { phase: "idle" }
  | { phase: "creating"; input: { id: string; deviceName: string } }
  | {
      phase: "failed";
      input: { id: string; deviceName: string };
      error: string;
    }
  | { phase: "checking"; attempt: DeviceConnectionRequest }
  | { phase: "result"; attempt: DeviceConnectionRequest };
const setupStorageKey = "lux-device-setup";
function clearSetupStorage() {
  try {
    sessionStorage.removeItem(setupStorageKey);
  } catch {
    /* Storage is optional. */
  }
}
type Approvals = {
  grants: {
    id: string;
    summary: string;
    accessName: string;
    expiresAt: string | null;
  }[];
  requests: {
    id: string;
    title: string;
    accessName: string;
    url: string;
    facts: { label: string; value: string }[];
  }[];
};
function AgentApprovals({ request }: { request: RequestFn }) {
  const [approvals, setApprovals] = useState<Approvals>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<{ id: string; message: string }>();
  useEffect(() => {
    let active = true;
    request<Approvals>("/api/approvals")
      .then((value) => {
        if (active) setApprovals(value);
      })
      // The connection list reports load failures for this dialog.
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [request]);
  const end = async (id: string) => {
    setBusy(id);
    setError(undefined);
    try {
      await request(`/api/approvals/grants/${id}`, "DELETE");
      setApprovals((value) =>
        value
          ? { ...value, grants: value.grants.filter((row) => row.id !== id) }
          : value,
      );
    } catch {
      setError({ id, message: "Could not turn off this approval. Try again." });
    } finally {
      setBusy("");
    }
  };
  if (!approvals?.requests.length && !approvals?.grants.length) return null;
  return (
    <>
      {approvals.requests.length ? (
        <section
          className="connection-applications"
          aria-labelledby="approval-requests-title"
        >
          <h2 id="approval-requests-title">Waiting for approval</h2>
          {approvals.requests.map((row) => (
            <section
              className="connection-record"
              key={row.id}
              aria-labelledby={`approval-request-${row.id}`}
            >
              <div className="connection-record-heading">
                <div className="connection-identity">
                  <h3 id={`approval-request-${row.id}`}>{row.title}</h3>
                  {row.facts[0] ? (
                    <p className="connection-meta">{row.facts[0].value}</p>
                  ) : null}
                  <p className="connection-meta">{row.accessName}</p>
                </div>
                <Button
                  variant="secondary"
                  onClick={() => window.location.assign(row.url)}
                >
                  Review
                </Button>
              </div>
            </section>
          ))}
        </section>
      ) : null}
      {approvals.grants.length ? (
        <section
          className="connection-applications"
          aria-labelledby="approval-grants-title"
        >
          <h2 id="approval-grants-title">Standing approvals</h2>
          {approvals.grants.map((row) => (
            <section
              className="connection-record"
              key={row.id}
              aria-labelledby={`approval-grant-${row.id}`}
            >
              <div className="connection-record-heading">
                <div className="connection-identity">
                  <h3 id={`approval-grant-${row.id}`}>{row.summary}</h3>
                  <p className="connection-meta">{row.accessName}</p>
                  <p className="connection-meta">
                    {row.expiresAt
                      ? `Ends ${date(row.expiresAt)}`
                      : "No end date"}
                  </p>
                </div>
                <ConfirmAction
                  destructive
                  title="Turn off this approval?"
                  description={`${row.accessName} will need approval again for ${row.summary}.`}
                  action="Turn off"
                  onConfirm={() => void end(row.id)}
                >
                  {(ask) => (
                    <Button
                      variant="secondary-destructive"
                      disabled={!!busy}
                      onClick={ask}
                    >
                      Turn off
                    </Button>
                  )}
                </ConfirmAction>
              </div>
              {error?.id === row.id ? (
                <p role="alert" className="form-error">
                  {error.message}
                </p>
              ) : null}
            </section>
          ))}
        </section>
      ) : null}
    </>
  );
}
export function AgentConnectionDialog({
  request,
  close,
}: {
  request: RequestFn;
  close: () => void;
}) {
  const [connections, setConnections] = useState<Connection[]>();
  const [deviceName, setDeviceName] = useState("This device");
  const [application, setApplication] = useState<"codex" | "other">("codex");
  const [setup, setSetup] = useState<SetupState>({ phase: "idle" });
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState<ReturnType<typeof readFailure>>();
  const [disconnectError, setDisconnectError] = useState<{
    id: string;
    message: string;
  }>();
  const [busy, setBusy] = useState("");
  const [copied, setCopied] = useState(false);
  const creating = useRef(false);
  const mounted = useRef(true);
  const connectionGeneration = useRef(0);
  const setupGeneration = useRef(0);
  const attempt = "attempt" in setup ? setup.attempt : undefined;
  const waiting = attempt?.status === "waiting";
  const checking = setup.phase === "checking";
  const prompt = attempt
    ? connectionSetupPrompt(window.location.origin, attempt, application)
    : "";
  const applicationLabel = application === "codex" ? "Codex" : "your agent";
  function receive(next: DeviceConnectionRequest) {
    setSetup((state) =>
      "attempt" in state &&
      state.attempt.id === next.id &&
      (state.attempt.status === "waiting" ||
        state.attempt.status === next.status)
        ? { phase: "result", attempt: next }
        : state,
    );
  }
  const [reading, setReading] = useState(false);
  async function loadConnections() {
    setReading(true);
    const generation = connectionGeneration.current;
    try {
      const rows = await request<Connection[]>("/api/connections");
      if (mounted.current && generation === connectionGeneration.current) {
        setConnections(rows);
        setLoadError(undefined);
      }
    } catch (cause) {
      if (mounted.current && generation === connectionGeneration.current)
        setLoadError(readFailure(cause, "Could not load connections."));
    } finally {
      if (mounted.current) setReading(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    if (/Mac/i.test(navigator.platform)) setDeviceName("This Mac");
    else if (/Win/i.test(navigator.platform)) setDeviceName("This PC");
    void loadConnections();
    const generation = setupGeneration.current;
    try {
      const saved = JSON.parse(
        sessionStorage.getItem(setupStorageKey) || "null",
      ) as { id?: string; application?: string } | null;
      if (
        saved?.id &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(saved.id)
      ) {
        void request<DeviceConnectionRequest>(
          `/api/connection-requests/${saved.id}`,
        )
          .then((next) => {
            if (!mounted.current || generation !== setupGeneration.current)
              return;
            if (!["waiting", "ready"].includes(next.status)) {
              clearSetupStorage();
              return;
            }
            setSetup((state) =>
              state.phase === "idle"
                ? { phase: "result", attempt: next }
                : state,
            );
            setApplication(saved.application === "other" ? "other" : "codex");
          })
          .catch(() => {
            if (mounted.current && generation === setupGeneration.current)
              clearSetupStorage();
          });
      }
    } catch {
      /* Storage is optional; never infer readiness when it is unavailable. */
    }
    return () => {
      mounted.current = false;
    };
  }, [request]);

  // Poll only the current attempt, at most once per ten seconds for ten minutes.
  // Closing/restarting ignores late responses. OAuth and older grants cannot
  // transition this state to ready; only the server's matching MCP proof can.
  useEffect(() => {
    if (!attempt || !waiting) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const id = attempt.id;
    const generation = setupGeneration.current;
    const expiresAt = attempt.expiresAt;
    async function poll() {
      if (Date.now() >= Date.parse(expiresAt)) {
        if (active)
          setSetup({
            phase: "result",
            attempt: { ...attempt!, status: "expired" },
          });
        return;
      }
      let again = true;
      try {
        const next = await request<DeviceConnectionRequest>(
          `/api/connection-requests/${id}`,
        );
        if (!active || generation !== setupGeneration.current) return;
        setError("");
        receive(next);
        again = next.status === "waiting";
        if (next.status === "ready") void loadConnections();
      } catch (cause) {
        if (active && generation === setupGeneration.current)
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not check this connection.",
          );
      }
      if (active && again) timer = setTimeout(() => void poll(), 10000);
    }
    timer = setTimeout(() => void poll(), 10000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [attempt?.id, attempt?.status, request]);

  useEffect(() => {
    if (!attempt || !["waiting", "ready"].includes(attempt.status)) return;
    const current = attempt;
    const timer = setTimeout(
      () => {
        setSetup((state) =>
          "attempt" in state && state.attempt.id === current.id
            ? {
                phase: "result",
                attempt: { ...state.attempt, status: "expired" },
              }
            : state,
        );
      },
      Math.max(0, Date.parse(current.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [attempt?.id, attempt?.expiresAt, attempt?.status]);

  async function copy(text = prompt) {
    const generation = setupGeneration.current;
    try {
      await navigator.clipboard.writeText(text);
      if (mounted.current && generation === setupGeneration.current)
        setCopied(true);
    } catch {
      if (mounted.current && generation === setupGeneration.current)
        setCopied(false);
    }
  }
  async function connect() {
    if (creating.current) return;
    setupGeneration.current++;
    creating.current = true;
    const input =
      setup.phase === "failed" && setup.input.deviceName === deviceName.trim()
        ? setup.input
        : { id: crypto.randomUUID(), deviceName: deviceName.trim() };
    setSetup({ phase: "creating", input });
    setError("");
    setCopied(false);
    try {
      const next = await request<DeviceConnectionRequest>(
        "/api/connection-requests",
        "POST",
        input,
      );
      if (!mounted.current) return;
      setSetup({ phase: "result", attempt: next });
      try {
        sessionStorage.setItem(
          setupStorageKey,
          JSON.stringify({ id: next.id, application }),
        );
      } catch {
        /* The verified server response remains usable without storage. */
      }
      await copy(
        connectionSetupPrompt(window.location.origin, next, application),
      );
    } catch (cause) {
      if (mounted.current) {
        setSetup({
          phase: "failed",
          input,
          error:
            cause instanceof Error
              ? cause.message
              : "Could not prepare this connection.",
        });
      }
    } finally {
      creating.current = false;
    }
  }
  async function check() {
    if (!attempt || checking) return;
    const current = attempt;
    const generation = setupGeneration.current;
    setSetup({ phase: "checking", attempt: current });
    setError("");
    try {
      const next = await request<DeviceConnectionRequest>(
        `/api/connection-requests/${current.id}`,
      );
      if (!mounted.current || generation !== setupGeneration.current) return;
      receive(next);
      if (next.status === "ready") void loadConnections();
    } catch (cause) {
      if (mounted.current && generation === setupGeneration.current) {
        setSetup((state) =>
          "attempt" in state && state.attempt.id === current.id
            ? { phase: "result", attempt: current }
            : state,
        );
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not check this connection.",
        );
      }
    }
  }
  async function disconnect(id: string) {
    connectionGeneration.current++;
    setBusy(id);
    setDisconnectError(undefined);
    try {
      await request(`/api/connections/${id}`, "DELETE");
      if (!mounted.current) return;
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
      if (attempt?.connection?.id === id)
        setSetup({
          phase: "result",
          attempt: { ...attempt, status: "disconnected" },
        });
    } catch {
      if (mounted.current)
        setDisconnectError({
          id,
          message: "Could not disconnect the application. Try again.",
        });
    } finally {
      if (mounted.current) setBusy("");
    }
  }
  return (
    <SettingRoot
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame id="agent-connections" title="Agent access" onClose={close}>
        <section
          className="connection-setup device-connection"
          aria-labelledby="connection-setup-title"
        >
          <h2 id="connection-setup-title">Connect an agent</h2>
          {setup.phase === "idle" ||
          setup.phase === "creating" ||
          setup.phase === "failed" ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void connect();
              }}
            >
              <label className="model-choice">
                Agent application
                <NativeSelect
                  aria-label="Agent application"
                  value={application}
                  disabled={setup.phase === "creating"}
                  onChange={(event) => {
                    setupGeneration.current++;
                    setApplication(event.target.value as "codex" | "other");
                  }}
                >
                  <option value="codex">Codex</option>
                  <option value="other">Other MCP application</option>
                </NativeSelect>
              </label>
              <Input
                label="Device name"
                required
                maxLength={80}
                value={deviceName}
                disabled={setup.phase === "creating"}
                onValueChange={(value) => {
                  setupGeneration.current++;
                  setDeviceName(value);
                }}
              />
              <Button type="submit" disabled={setup.phase === "creating"}>
                {setup.phase === "creating"
                  ? "Preparing connection…"
                  : "Connect this device"}
              </Button>
            </form>
          ) : attempt?.status === "ready" ? (
            <>
              <p role="status" className="device-connection-result">
                Ready on this device
              </p>
              <p>
                {attempt.connection?.name} · {attempt.deviceName}
              </p>
              <p>
                Verified {date(attempt.verifiedAt!)}. Expires{" "}
                {date(attempt.connection!.expiresAt)}.
              </p>
            </>
          ) : waiting ? (
            <>
              <p role="status">
                Waiting for {applicationLabel} to verify {attempt.deviceName}.
              </p>
              <p>
                {copied
                  ? `Paste the setup request into ${applicationLabel}.`
                  : `Copy the setup request and give it to ${applicationLabel}.`}
              </p>
              <div className="device-connection-actions">
                <Button onClick={() => void copy()}>Copy setup request</Button>
                <Button
                  variant="secondary"
                  disabled={checking}
                  onClick={() => void check()}
                >
                  {checking ? "Checking…" : "Check connection"}
                </Button>
              </div>
              <details className="device-connection-prompt">
                <summary>Setup request</summary>
                <InputArea
                  aria-label="Setup request"
                  readOnly
                  value={prompt}
                  rows={7}
                  onFocus={(event) => event.currentTarget.select()}
                />
              </details>
            </>
          ) : (
            <>
              <p role="status">
                {attempt?.status === "expired"
                  ? "Setup request expired."
                  : "This connection was disconnected."}
              </p>
              <Button
                onClick={() => {
                  setupGeneration.current++;
                  setSetup({ phase: "idle" });
                  clearSetupStorage();
                  setError("");
                }}
              >
                Try again
              </Button>
            </>
          )}
          {error || setup.phase === "failed" ? (
            <p role="alert" className="form-error">
              {setup.phase === "failed" ? setup.error : error}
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
            <ReadError
              {...loadError}
              pending={reading}
              retry={() => void loadConnections()}
            />
          ) : null}
          {!loadError && !reading && connections?.length === 0 ? (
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
                  <h3 id={`connection-${connection.id}`}>
                    {connection.name}
                    {connection.device_name
                      ? ` · ${connection.device_name}`
                      : ""}
                  </h3>
                  <p className="connection-meta">
                    {new URL(connection.redirect_uri).origin}
                  </p>
                  <p className="connection-meta">
                    {connection.last_used_at
                      ? `Last used ${date(connection.last_used_at)}`
                      : "Not used yet"}
                    {connection.mcp_verified_at
                      ? ` · Verified ${date(connection.mcp_verified_at)}`
                      : ""}
                  </p>
                  <p className="connection-meta" role="status">
                    {connection.revoked_at
                      ? "Disconnected"
                      : `Expires ${date(connection.expires_at)}`}
                  </p>
                </div>
                {!connection.revoked_at ? (
                  <ConfirmAction
                    destructive
                    title={`Disconnect ${connection.name}${connection.device_name ? " · " + connection.device_name : ""}?`}
                    description="This device will lose API access. Existing runs will continue."
                    action="Disconnect"
                    onConfirm={() => void disconnect(connection.id)}
                  >
                    {(ask) => (
                      <Button
                        variant="secondary-destructive"
                        disabled={!!busy}
                        onClick={ask}
                      >
                        Disconnect
                      </Button>
                    )}
                  </ConfirmAction>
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
        </section>
        <AgentApprovals request={request} />
      </DialogFrame>
    </SettingRoot>
  );
}
