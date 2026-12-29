import { Button } from "@cloudflare/kumo/components/button";
import type { PaymentMethod } from "../../src/domain.ts";
import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  PROVIDERS,
  modelProvider,
  providerKeyName,
  type ModelId,
  type ProviderId,
} from "../../src/models.ts";
import {
  scheduleCreditsShort,
  scheduleKeyRequired,
  scheduleKeyRefused,
} from "../../src/schedule-limits.ts";
import type { State } from "../model.ts";
import { NativeSelect } from "../ui.tsx";

export type OpenProviderKeys = (provider: ProviderId) => void;

/** Whether Lux credits can pay for hosted runs of this agent. */
export const creditsOffered = (
  state: State,
  agent?: { model?: string; execution?: string },
) =>
  !!state.hosted &&
  !!state.prepaid &&
  modelProvider(agent?.model) === "anthropic" &&
  agent?.execution !== "local_worker";

/** The Claude model an agent could switch to so that Lux credits can pay. */
export function creditsModel(
  state: State,
  agent?: { model?: string; execution?: string },
): ModelId | undefined {
  const model = (state.allowedModels ?? MODEL_IDS)
    .filter((id) => modelProvider(id) === "anthropic")
    .sort(
      (a, b) =>
        Number(b === "claude-sonnet-5-5") - Number(a === "claude-sonnet-5-5"),
    )[0];
  return model && creditsOffered(state, { ...agent, model })
    ? model
    : undefined;
}

/** Whether nobody saved a key that this agent's provider accepts. */
export function keyMissing(
  state: State,
  agent?: { model?: string; providerKeyId?: string | null },
) {
  const provider = modelProvider(agent?.model);
  const ready = state.providerKeys?.[provider];
  return (
    !!state.hosted &&
    !agent?.providerKeyId &&
    !state.billingKeys?.some(
      (key) => key.provider === provider && key.configured,
    ) &&
    !(ready
      ? ready.configured && ready.validated
      : provider === "openai" && state.keyPresent)
  );
}

/** A model that neither a saved key nor Lux credits can pay for. The server
 * refuses to save a new agent on it. */
export const unpayable = (
  state: State,
  agent: { model?: string; execution?: string; providerKeyId?: string | null },
) =>
  !!state.prepaid && keyMissing(state, agent) && !creditsOffered(state, agent);

/** Says which key a model needs, and offers the two ways on. */
export function ModelNeedsKey({
  state,
  agent,
  open,
  choose,
}: {
  state: State;
  agent: { model?: ModelId; execution?: string };
  open: OpenProviderKeys;
  choose: (model: ModelId) => void;
}) {
  const model = agent.model ?? DEFAULT_MODEL;
  const provider = modelProvider(model);
  const canAdd =
    !state.permissions || state.permissions.includes("credentials");
  const claude = creditsModel(state, agent);
  return (
    <div className="model-needs-key" role="status">
      <p className="hint">
        {MODELS[model].name} needs {providerKeyName(provider)}.
        {canAdd ? "" : " Ask an admin to add one."}
      </p>
      <div>
        {canAdd ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => open(provider)}
          >
            Add {PROVIDERS[provider]} key
          </Button>
        ) : null}
        {claude ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => choose(claude)}
          >
            Use Claude with Lux credits
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** What pays for a schedule that nobody has chosen a payment for yet. */
export const suggestedPayment = (state: State, model: string): PaymentMethod =>
  state.billingKeys?.some((key) => key.provider === modelProvider(model))
    ? "customer_key"
    : "prepaid";

/** What pays for scheduled runs: Lux credits or a saved key. */
export function SchedulePayment({
  method,
  choose,
  maxCostDollars,
  ...key
}: {
  state: State;
  model: string;
  execution?: string;
  selected?: string | null;
  open: OpenProviderKeys;
  method: PaymentMethod;
  choose: (method: PaymentMethod) => void;
  maxCostDollars: string;
}) {
  if (!creditsOffered(key.state, key)) return <ScheduleKey {...key} />;
  const cost = Number(maxCostDollars);
  return (
    <>
      <label className="model-choice">
        Pay with
        <NativeSelect
          id="schedule-payment"
          aria-label="Pay with"
          value={method}
          onChange={(event) => choose(event.target.value as PaymentMethod)}
        >
          <option value="prepaid">Lux credits</option>
          <option value="customer_key">My Anthropic key</option>
        </NativeSelect>
      </label>
      {method === "prepaid" ? (
        <p className="hint">
          {cost > 0
            ? `Lux holds $${cost.toFixed(2)} before each run and refunds what it doesn’t use. `
            : ""}
          If you don’t have enough credits, the run is skipped.
        </p>
      ) : (
        <ScheduleKey {...key} />
      )}
    </>
  );
}

/** Says that a schedule skipped its last run because the credits ran short. */
export function ScheduleCredits({ buy }: { buy?: () => void }) {
  return (
    <div className="schedule-key">
      <p className="settings-list-note">
        {`The last run was skipped. ${scheduleCreditsShort}`}
      </p>
      {buy ? (
        <Button type="button" variant="secondary" size="sm" onClick={buy}>
          Buy credits
        </Button>
      ) : null}
    </div>
  );
}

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
