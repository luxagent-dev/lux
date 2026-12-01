"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Select } from "@cloudflare/kumo/components/select";
import type { Finding } from "../src/domain.ts";
import type { RequestFn } from "./model.ts";
import { DialogFrame } from "./ui.tsx";

type Status = { connected: boolean; workspace?: string };
type Team = { id: string; name: string; key: string };
type Issue = { id: string; identifier: string; title: string; url: string };
type Link = Pick<Issue, "id" | "identifier" | "url">;

export function LinearConnection({ request }: { request: RequestFn }) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void request<Status>("/api/integrations/linear")
      .then(setStatus)
      .catch((cause) =>
        setError(
          cause instanceof Error ? cause.message : "Could not load Linear.",
        ),
      );
  }, [request]);
  const disconnect = async () => {
    setBusy(true);
    setError("");
    try {
      setStatus(await request<Status>("/api/integrations/linear", "DELETE"));
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not disconnect Linear.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <LayerCard className="chat-destination">
      <div>
        <h3>Linear</h3>
        <p>
          {status?.connected
            ? `Connected to ${status.workspace}.`
            : status
              ? "Not connected. Create or link issues from confirmed findings."
              : error
                ? "Connection status unavailable."
                : "Loading connection status..."}
        </p>
      </div>
      <div className="chat-actions">
        {status?.connected ? (
          <Button
            variant="secondary-destructive"
            disabled={busy}
            onClick={() => void disconnect()}
          >
            Disconnect Linear
          </Button>
        ) : (
          <Button
            disabled={!status || busy}
            onClick={() => {
              window.location.href = "/api/integrations/linear/start";
            }}
          >
            Connect Linear
          </Button>
        )}
      </div>
      {!status?.connected ? (
        <p className="hint">
          Lux asks for read access and permission to create issues. It checks
          for matches only when you open a finding.
        </p>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </LayerCard>
  );
}

export function LinearFindingDialog({
  finding,
  request,
  close,
}: {
  finding: Finding;
  request: RequestFn;
  close: () => void;
}) {
  const [status, setStatus] = useState<Status>();
  const [link, setLink] = useState<Link | null>();
  const [teams, setTeams] = useState<Team[]>([]);
  const [teamId, setTeamId] = useState("");
  const [query, setQuery] = useState(finding.title.slice(0, 100));
  const [issues, setIssues] = useState<Issue[]>([]);
  const [searched, setSearched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    Promise.all([
      request<Status>("/api/integrations/linear"),
      request<Link | null>(`/api/findings/${finding.id}/linear`),
    ])
      .then(async ([connection, saved]) => {
        if (!active) return;
        setStatus(connection);
        setLink(saved);
        if (!connection.connected && !saved) {
          window.location.assign(
            `/api/integrations/linear/start?findingId=${encodeURIComponent(finding.id)}`,
          );
          return;
        }
        if (connection.connected && !saved) {
          const initialQuery = finding.title.slice(0, 100).trim();
          const [list, matches] = await Promise.all([
            request<Team[]>("/api/integrations/linear/teams"),
            initialQuery.length >= 3
              ? request<Issue[]>(
                  `/api/integrations/linear/issues?query=${encodeURIComponent(initialQuery)}`,
                )
              : Promise.resolve([]),
          ]);
          if (active) {
            setTeams(list);
            setTeamId(list[0]?.id || "");
            setIssues(matches);
            setSearched(initialQuery.length >= 3);
          }
        }
      })
      .catch(
        (cause) =>
          active &&
          setError(
            cause instanceof Error ? cause.message : "Could not load Linear.",
          ),
      );
    return () => {
      active = false;
    };
  }, [finding.id, finding.title, request]);
  const search = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      setIssues(
        await request<Issue[]>(
          `/api/integrations/linear/issues?query=${encodeURIComponent(query)}`,
        ),
      );
      setSearched(true);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not search Linear.",
      );
    } finally {
      setBusy(false);
    }
  };
  const send = async (body: { teamId: string } | { issueId: string }) => {
    setBusy(true);
    setError("");
    try {
      setLink(
        await request<Link>(`/api/findings/${finding.id}/linear`, "POST", body),
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not link the issue.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => !open && close()}
      disablePointerDismissal={busy}
    >
      <DialogFrame
        id="linear-finding-dialog"
        title="Linear issue"
        description={finding.title}
        onClose={close}
        footer={
          !link && status?.connected ? (
            <Button
              disabled={busy || !teamId}
              onClick={() => void send({ teamId })}
            >
              Create issue
            </Button>
          ) : undefined
        }
      >
        {link ? (
          <p>
            Linked to{" "}
            <a href={link.url} target="_blank" rel="noreferrer">
              {link.identifier}
            </a>
            .
          </p>
        ) : status?.connected ? (
          <>
            <form onSubmit={(event) => void search(event)}>
              <Input
                id="linear-search"
                label="Search issues"
                value={query}
                onValueChange={setQuery}
                minLength={3}
                maxLength={100}
                required
              />
              <Button type="submit" variant="secondary" disabled={busy}>
                Search
              </Button>
            </form>
            {searched ? (
              issues.length ? (
                <ul>
                  {issues.map((item) => (
                    <li key={item.id}>
                      <a href={item.url} target="_blank" rel="noreferrer">
                        {item.identifier}: {item.title}
                      </a>{" "}
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void send({ issueId: item.id })}
                      >
                        Link issue
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No matching issues.</p>
              )
            ) : null}
            {teams.length === 1 ? (
              <p>Team: {teams[0]?.name}</p>
            ) : (
              <Select
                id="linear-team"
                label="Team for a new issue"
                value={teamId}
                onValueChange={(value) => setTeamId(value || "")}
                items={Object.fromEntries(
                  teams.map((item) => [item.id, `${item.name} (${item.key})`]),
                )}
              />
            )}
            <p className="hint">
              A new issue includes the finding title, steps, result, and a link
              back to Lux.
            </p>
          </>
        ) : status ? (
          <Button
            onClick={() => {
              window.location.assign(
                `/api/integrations/linear/start?findingId=${encodeURIComponent(finding.id)}`,
              );
            }}
          >
            Connect Linear
          </Button>
        ) : (
          <p>Loading Linear connection...</p>
        )}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </DialogFrame>
    </Dialog.Root>
  );
}
