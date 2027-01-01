import { ConfirmAction } from "./confirmation.tsx";
import { ReadError, useRead } from "./read-error.tsx";
import { workspaceApi } from "./workspace-api.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Banner } from "@cloudflare/kumo/components/banner";
import { SettingsSurface } from "./ui.tsx";
import { date, type RequestFn } from "./model.ts";
import type { AuditEvent } from "../src/workspace-audit-inputs.ts";

type Delivery = {
  configured: boolean;
  state: "ready" | "delivering" | "paused" | "unconfigured";
  destinationHost?: string;
  lastError?: string;
  deliveredAt?: string;
};
export function WorkspaceAuditDialog({
  request,
  close,
}: {
  request: RequestFn;
  close: () => void;
}) {
  const loadAttempt = useRef(0);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [delivery, setDelivery] = useState<Delivery>();
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const [filters, setFilters] = useState<{ actor?: string; action?: string }>(
    {},
  );
  const [phase, setPhase] = useState<"loading" | "ready" | "saving">("loading");
  const [error, setError] = useState("");
  const load = useCallback(
    async (cursor?: string) => {
      const attempt = ++loadAttempt.current;
      const query = new URLSearchParams({
        direction: "backward",
        ...filters,
        ...(cursor ? { cursor } : {}),
      });
      const result = await request<{
        events: AuditEvent[];
        nextCursor: string | null;
      }>(`/api/workspace/audit?${query}`);
      if (attempt !== loadAttempt.current) return;
      setEvents((current) =>
        cursor ? [...current, ...result.events] : result.events,
      );
      setCursor(result.nextCursor);
    },
    [request, filters],
  );
  const refreshDelivery = useCallback(
    async () =>
      setDelivery(await request<Delivery>("/api/workspace/audit/stream")),
    [request],
  );
  const deliveryError = useRead(
    refreshDelivery,
    "Could not load audit history.",
  );
  useEffect(() => {
    let active = true;
    setPhase("loading");
    void load()
      .catch(
        (cause) =>
          active &&
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not load audit history.",
          ),
      )
      .finally(() => {
        if (active) setPhase("ready");
      });
    return () => {
      active = false;
      loadAttempt.current++;
    };
  }, [load]);
  const act = async (work: () => Promise<void>) => {
    if (phase !== "ready") return;
    setPhase("saving");
    setError("");
    try {
      await work();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not update audit delivery.",
      );
    } finally {
      setPhase("ready");
    }
  };
  return (
    <SettingsSurface
      id="workspace-audit-dialog"
      title="Audit log"
      close={close}
    >
      {error ? <Banner variant="error">{error}</Banner> : null}
      <div className="actions">
        <Button
          disabled={phase !== "ready"}
          onClick={() => void act(() => load())}
        >
          Refresh audit log
        </Button>
        <Button
          onClick={() =>
            location.assign(
              workspaceApi(
                "/api/workspace/audit/export?direction=backward&limit=100",
              ),
            )
          }
        >
          Download latest 100 events
        </Button>
      </div>
      <details>
        <summary>Filter audit history</summary>
        <form
          className="workspace-management"
          onSubmit={(event) => {
            event.preventDefault();
            setFilters({
              ...(actor.trim() ? { actor: actor.trim() } : {}),
              ...(action.trim() ? { action: action.trim() } : {}),
            });
          }}
        >
          <Input
            label="Actor ID"
            value={actor}
            onValueChange={setActor}
            maxLength={200}
          />
          <Input
            label="Action"
            value={action}
            onValueChange={setAction}
            maxLength={200}
          />
          <Button type="submit" disabled={phase !== "ready"}>
            Apply audit filters
          </Button>
        </form>
      </details>
      <details>
        <summary>Audit delivery</summary>
        {deliveryError ? (
          <ReadError {...deliveryError} />
        ) : delivery ? (
          <>
            <p>
              {delivery?.configured
                ? `${delivery.destinationHost} · ${delivery.state === "paused" ? "Paused" : delivery.state === "delivering" ? "Delivering" : "Ready"}`
                : "No destination configured. Lux keeps audit history for 400 days."}
            </p>
            {delivery?.lastError ? (
              <p role="status">{delivery.lastError}</p>
            ) : null}
            <form
              className="workspace-management"
              onSubmit={(event) => {
                event.preventDefault();
                void act(async () => {
                  await request("/api/workspace/audit/stream", "PUT", {
                    url,
                    secret,
                  });
                  setSecret("");
                  await load();
                  await refreshDelivery();
                });
              }}
            >
              <Input
                label="Audit destination URL"
                type="url"
                value={url}
                onValueChange={setUrl}
                required
                disabled={phase !== "ready"}
              />
              <Input
                label="Audit signing key"
                type="password"
                value={secret}
                onValueChange={setSecret}
                minLength={32}
                required
                disabled={phase !== "ready"}
              />
              <div className="actions">
                <Button type="submit" disabled={phase !== "ready"}>
                  Save audit delivery
                </Button>
                <Button
                  disabled={phase !== "ready"}
                  onClick={() =>
                    setSecret(
                      btoa(
                        String.fromCharCode(
                          ...crypto.getRandomValues(new Uint8Array(32)),
                        ),
                      ),
                    )
                  }
                >
                  Generate signing key
                </Button>
                {delivery?.configured ? (
                  <ConfirmAction
                    destructive
                    title={`Disconnect audit delivery?`}
                    description={`Lux keeps audit history for 400 days.`}
                    action="Disconnect"
                    onConfirm={() => {
                      void act(async () => {
                        await request("/api/workspace/audit/stream", "DELETE");
                        await refreshDelivery();
                        await load();
                      });
                    }}
                  >
                    {(ask) => (
                      <Button
                        disabled={phase !== "ready"}
                        type="button"
                        onClick={ask}
                      >
                        Disconnect audit delivery
                      </Button>
                    )}
                  </ConfirmAction>
                ) : null}
              </div>
            </form>
          </>
        ) : (
          <p role="status">Loading…</p>
        )}
      </details>
      {phase === "loading" ? <p role="status">Loading audit history…</p> : null}
      <ol className="record-list audit-events">
        {events.map((event) => (
          <li key={event.id} className="record-row">
            <div>
              <strong>{event.action}</strong>
              <p>
                <code>{event.actor}</code>
              </p>
              <p>
                {date(event.created_at)} ·{" "}
                {event.outcome === "denied" ? "Denied" : "Succeeded"}
              </p>
              {event.resources.length || event.resource_id ? (
                <details>
                  <summary>Affected resources</summary>
                  <pre>
                    {JSON.stringify(
                      event.resources.length
                        ? event.resources
                        : event.resource_id,
                      null,
                      2,
                    )}
                  </pre>
                </details>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      {cursor ? (
        <Button
          disabled={phase !== "ready"}
          onClick={() => void act(() => load(cursor))}
        >
          Load older events
        </Button>
      ) : null}
    </SettingsSurface>
  );
}
