import { Button } from "@cloudflare/kumo/components/button";
import { modelProvider, type ProviderId } from "../src/models.ts";
import { scheduleKeyRequired } from "../src/schedule-limits.ts";
import type { State } from "./model.ts";

export type OpenProviderKeys = (provider: ProviderId) => void;

export function ScheduleKey({
  state,
  model,
  selected,
  open,
  skipped = false,
}: {
  state: State;
  model?: string;
  selected?: string | null;
  open: OpenProviderKeys;
  skipped?: boolean;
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
  if (!state.hosted || (!skipped && ready)) return null;
  const canEdit =
    !state.permissions || state.permissions.includes("credentials");
  return (
    <p className={skipped ? "settings-list-note" : "hint"}>
      {skipped ? "Last skipped: " : ""}
      {!canEdit && !skipped
        ? "Ask an admin to add a provider key for scheduled tests."
        : scheduleKeyRequired}
      {canEdit ? (
        <>
          {" "}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => open(provider)}
          >
            Provider keys
          </Button>
        </>
      ) : null}
    </p>
  );
}
