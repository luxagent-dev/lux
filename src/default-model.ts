import { launchDefaults } from "./launch-defaults.ts";
import { UserError } from "./domain.ts";
import {
  DEFAULT_MODEL,
  MODELS,
  modelProvider,
  PREFERRED_MODELS,
  preferredModel,
  providerKeyName,
  type ModelId,
} from "./models.ts";
import type { PostgresStore } from "./postgres.ts";
import { hostedCreditKey, hostedCreditsEnabled } from "./prepaid.ts";
import {
  providerKeyCatalog,
  type SavedProviderKey,
} from "./provider-key-storage.ts";
import { allowedWorkspaceModels } from "./workspace-policy-inputs.ts";
import { workspacePolicy } from "./workspace-policy.ts";

/** The model for a new agent when nobody chose a default: one that a saved key
 * can pay for, or else one that Lux credits can. */
export function payableModel(
  keys: SavedProviderKey[],
  allowed: ModelId[],
): ModelId {
  const providers = PREFERRED_MODELS.map(([provider]) => provider);
  return (
    preferredModel(
      [
        ...providers.filter((provider) =>
          keys.some((key) => key.provider === provider),
        ),
        ...providers.filter((provider) => hostedCreditKey(provider)),
      ],
      allowed,
    ) ?? DEFAULT_MODEL
  );
}

/** The account's default model, chosen by someone or picked by Lux. */
export async function accountDefaultModel(store: PostgresStore) {
  const { model } = await launchDefaults(store);
  if (model) return model;
  const { keys } = await providerKeyCatalog(store);
  return payableModel(
    keys,
    allowedWorkspaceModels(await workspacePolicy(store)),
  );
}

// New agents that omit a model use the account default model. An agent without a
// model runs Lux's own default, so that one is not saved.
export async function withDefaultModel<
  T extends { model?: ModelId; execution?: string },
>(store: PostgresStore, agent: T): Promise<T> {
  if (agent.model !== undefined) return agent;
  const { model } = await launchDefaults(store);
  if (model) return { ...agent, model };
  // Lux credits and the models they pay for need the hosted sandbox.
  if (agent.execution === "local_worker") return agent;
  const picked = await accountDefaultModel(store);
  return picked === DEFAULT_MODEL ? agent : { ...agent, model: picked };
}

/** Refuses a model that nothing can pay for: its provider has no saved key and
 * Lux credits don't cover it. Settings saved before their key went away still
 * save. Without credits everyone needs a key, so an agent may come first. */
export async function requirePayableModel(
  store: PostgresStore,
  agent: { model?: ModelId; execution?: string },
  current?: { model?: ModelId },
) {
  const provider = modelProvider(agent.model);
  if (!hostedCreditsEnabled()) return;
  if (current && modelProvider(current.model) === provider) return;
  if (hostedCreditKey(provider) && agent.execution !== "local_worker") return;
  await requireSavedModelKey(store, agent.model ?? DEFAULT_MODEL);
}

export async function requireSavedModelKey(
  store: PostgresStore,
  model: ModelId,
) {
  const provider = modelProvider(model);
  const { keys } = await providerKeyCatalog(store);
  if (keys.some((key) => key.provider === provider)) return;
  const next = hostedCreditsEnabled()
    ? "Save one first, or choose a Claude model in the hosted sandbox to pay with Lux credits."
    : "Save one first.";
  throw new UserError(
    `${MODELS[model].name} needs ${providerKeyName(provider)}. ${next}`,
    409,
  );
}
