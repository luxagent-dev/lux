import { launchDefaults } from "./launch-defaults.ts";
import {
  DEFAULT_MODEL,
  modelProvider,
  type ModelId,
  type ProviderId,
} from "./models.ts";
import type { PostgresStore } from "./postgres.ts";
import { hostedCreditKey } from "./prepaid.ts";
import {
  providerKeyCatalog,
  type SavedProviderKey,
} from "./provider-key-storage.ts";
import { allowedWorkspaceModels } from "./workspace-policy-inputs.ts";
import { workspacePolicy } from "./workspace-policy.ts";

// The model Lux picks for each provider, in the order Lux prefers them.
const PREFERRED: [ProviderId, ModelId][] = [
  ["openai", DEFAULT_MODEL],
  ["anthropic", "claude-sonnet-5-5"],
  ["google", "gemini-4-carbon"],
];

/** The model for a new agent when nobody chose a default: one that a saved key
 * can pay for, or else one that Lux credits can. */
export function payableModel(
  keys: SavedProviderKey[],
  allowed: ModelId[],
): ModelId {
  const saved = PREFERRED.filter(([provider]) =>
    keys.some((key) => key.provider === provider),
  );
  const credits = PREFERRED.filter(([provider]) => hostedCreditKey(provider));
  for (const [provider, model] of [...saved, ...credits]) {
    const choice = allowed.includes(model)
      ? model
      : allowed.find((id) => modelProvider(id) === provider);
    if (choice) return choice;
  }
  return DEFAULT_MODEL;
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
