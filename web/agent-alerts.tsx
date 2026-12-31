import { useCallback, useEffect, useState } from "react";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { savedAlerts, shownAlerts } from "../src/bug-alerts.ts";
import { Button } from "./arc/button.tsx";
import type { AlertRecipient, RequestFn, WebhookStatus } from "./model.ts";
import { countOf } from "./editor-setting.tsx";

const ALERTS = {
  "finding.confirmed": "Bugs found",
  "run.failed": "Failed runs",
  "run.thread": "Run threads",
  "schedule.completed": "Schedule completion",
};
const SERVICES = {
  slack: "Slack",
  discord: "Discord",
  email: "Email",
  github: "GitHub",
  automation: "Webhook",
};
export type AlertPlace = { id: string; service: string; name: string };

/** Where this workspace's alerts go, or undefined when Lux can't say. */
export function useAlertPlaces({
  enabled,
  projectId,
  request,
}: {
  enabled: boolean;
  projectId?: string;
  request: RequestFn;
}) {
  const [places, setPlaces] = useState<AlertPlace[]>();
  const refresh = useCallback(
    (signal?: AbortSignal) =>
      Promise.all([
        request<WebhookStatus[]>("/api/account/webhooks"),
        request<{ recipients: AlertRecipient[] }>(
          "/api/account/webhook/recipients",
        ),
      ]).then(
        ([statuses, { recipients }]) => {
          if (signal?.aborted) return;
          setPlaces([
            ...statuses
              .filter((status) => status.configured)
              .map((status) => ({
                id: status.kind ?? "automation",
                service: SERVICES[status.kind ?? "automation"],
                name: status.channelName ?? status.target ?? "Connected",
              })),
            ...recipients
              .filter(
                ({ state, projects }) =>
                  state === "confirmed" &&
                  (!projects || projects.some(({ id }) => id === projectId)),
              )
              .map(({ id, email }) => ({ id, service: "Email", name: email })),
          ]);
        },
        () => {
          if (!signal?.aborted) setPlaces(undefined);
        },
      ),
    [request, projectId],
  );
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const update = () => void refresh(controller.signal);
    update();
    // Connecting a channel can finish in another tab.
    window.addEventListener("focus", update);
    return () => {
      controller.abort();
      window.removeEventListener("focus", update);
    };
  }, [enabled, refresh]);
  return { places, refresh };
}

export function alertSummary(events: string[], places?: AlertPlace[]) {
  const chosen = shownAlerts(events).map(
    (event) => ALERTS[event as keyof typeof ALERTS] ?? event,
  );
  if (!chosen.length) return { value: "None", low: false };
  const what = countOf(chosen, "alerts");
  if (!places) return { value: what, low: false };
  return places.length
    ? {
        value: `${what} to ${places.length > 1 ? `${places.length} places` : places[0]!.name}`,
        low: false,
      }
    : { value: "Not connected", low: true };
}

export function AgentAlerts({
  events,
  change,
  places,
  hosted,
  canConnect,
  connect,
}: {
  events: string[];
  change: (events: string[]) => void;
  places?: AlertPlace[];
  hosted: boolean;
  canConnect: boolean;
  connect: () => void;
}) {
  const threads =
    places?.length &&
    events.includes("run.thread") &&
    !places.some(({ id }) => id === "slack" || id === "discord");
  return (
    <>
      <Checkbox.Group
        legend="Send alerts for"
        value={shownAlerts(events)}
        onValueChange={(values) => change(savedAlerts(values))}
      >
        {Object.entries(ALERTS).map(([event, label]) => (
          <Checkbox.Item key={event} value={event} label={label} />
        ))}
      </Checkbox.Group>
      {threads ? (
        <p className="hint">Run threads need Slack or Discord.</p>
      ) : null}
      {!hosted ? null : canConnect ? (
        <div className="alert-places">
          <h3>Send them to</h3>
          {places?.length ? (
            <>
              <ul>
                {places.map((place) => (
                  <li key={place.id}>
                    <span>{place.service}</span>
                    <span>{place.name}</span>
                  </li>
                ))}
              </ul>
              <p className="hint">Other agents send here too.</p>
            </>
          ) : places ? (
            <p className="alert-places-none">
              Nothing is connected, so no alerts will be sent.
            </p>
          ) : (
            <p className="hint">Open Connections to see where alerts go.</p>
          )}
          <Button onClick={connect}>
            {places && !places.length
              ? "Connect Slack, Discord or email"
              : "Manage connections"}
          </Button>
        </div>
      ) : (
        <p className="hint">An admin chooses where alerts go.</p>
      )}
    </>
  );
}
