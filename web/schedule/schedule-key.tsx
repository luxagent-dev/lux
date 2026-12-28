import { Button } from "@cloudflare/kumo/components/button";
import { modelProvider, type ProviderId } from "../../src/models.ts";
import {
  scheduleKeyRequired,
  scheduleKeyRefused,
} from "../../src/schedule-limits.ts";
import type { State } from "../model.ts";

export type OpenProviderKeys = (provider: ProviderId) => void;

export function ScheduleKey({
  state,
  model,
  selected,
  open,
  skipped,
  agentUpdatedAt,
}: {
  state: State;
  model?: string;
  selected?: string | null;
  open: OpenProviderKeys;
  skipped?: string;
  agentUpdatedAt?: string;
}) {
  const provider = modelProvider(model);
  const key = state.billingKeys?.find(
    (item) =>
      item.provider === provider &&
      (selected ? item.id === selected : item.isDefault),
  );
  const ready = key
    ? key.configured && key.validated
    : !selected &&
      !state.billingKeys &&
      (state.providerKeys?.[provider]?.validated ??
        (provider === "openai" && state.keyPresent));
  // The skip was recorded no later than the agent's last update.
  const savedAt =
    key?.updatedAt ??
    (!selected && !state.billingKeys
      ? state.providerKeys?.[provider]?.updatedAt
      : null);
  const savedSince =
    ready &&
    savedAt &&
    agentUpdatedAt &&
    Date.parse(savedAt) > Date.parse(agentUpdatedAt);
  const refused =
    (skipped === scheduleKeyRefused && !savedSince) ||
    (key?.configured && !key.validated);
  if (!state.hosted || (ready && !refused)) return null;
  const canEdit =
    !state.permissions || state.permissions.includes("credentials");
  const message = refused
    ? scheduleKeyRefused
    : !canEdit && !skipped
      ? "Ask an admin to add an AI key for scheduled runs."
      : scheduleKeyRequired;
  return (
    <div className="schedule-key">
      <p className={skipped ? "settings-list-note" : "hint"}>
        {skipped ? "The last run was skipped. " : ""}
        {message}
      </p>
      {canEdit ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => open(provider)}
        >
          {refused ? "Check your key" : "Add a key"}
        </Button>
      ) : null}
    </div>
  );
}
