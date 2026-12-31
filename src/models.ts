// Reviewed 2026-11-29 against provider model, lifecycle, agent and pricing docs.
// Keep accepted aliases closed. Image/audio-only, retired, and soon-retiring
// aliases are excluded. Restricted models still require provider account access.
// Sources: https://developers.openai.com/api/docs/models/all
// https://developers.openai.com/api/docs/guides/agents-api/configuration
// https://platform.claude.com/docs/en/about-claude/model-deprecations
// https://platform.claude.com/docs/en/managed-agents/overview
// https://aistudio.google.com/docs/interactions-overview#supported-models-agents
// Rates are USD micros per million tokens. New tiered models use a conservative
// long-context ceiling because managed-session usage aggregates multiple calls.
function entry(
  name: string,
  input: number,
  cached: number,
  output: number,
  pricingNote?: string,
) {
  return { name, input, cached, output, pricingNote };
}
export const MODELS = {
  "gpt-6.2-sol": entry("GPT-6.2 Sol", 2000000, 100000, 10000000),
  "gpt-6.2-astra": entry(
    "GPT-6.2 Astra",
    16000000,
    800000,
    60000000,
    "Estimates use long-context rates",
  ),
  "gpt-6-astra": entry(
    "GPT-6 Astra",
    20000000,
    2000000,
    75000000,
    "Estimates use long-context rates",
  ),
  "gpt-6.1-sol": entry("GPT-6.1 Sol", 2000000, 100000, 10000000),
  "gpt-6.1-terra": entry("GPT-6.1 Terra", 1000000, 50000, 5000000),
  "gpt-6-luna": entry("GPT-6 Luna", 100000, 10000, 500000),
  "gpt-6-sol": entry(
    "GPT-6 Sol",
    4000000,
    400000,
    15000000,
    "Estimates use long-context rates",
  ),
  "gpt-5.6-sol": entry(
    "GPT-5.6 Sol",
    8000000,
    800000,
    30000000,
    "Estimates use long-context rates",
  ),
  "gpt-5.6-terra": entry(
    "GPT-5.6 Terra",
    4000000,
    400000,
    18000000,
    "Estimates use long-context rates",
  ),
  "gpt-5.6-luna": entry(
    "GPT-5.6 Luna",
    400000,
    40000,
    1800000,
    "Estimates use long-context rates",
  ),
  "gpt-5.5": entry(
    "GPT-5.5",
    10000000,
    1000000,
    45000000,
    "Estimates use long-context rates",
  ),
  "gpt-5.5-pro": entry(
    "GPT-5.5 Pro",
    60000000,
    60000000,
    270000000,
    "Estimates use long-context rates; prompt caching is unavailable",
  ),
  "gpt-5.4": entry(
    "GPT-5.4",
    5000000,
    500000,
    22500000,
    "Estimates use long-context rates",
  ),
  "gpt-5.4-mini": entry("GPT-5.4 mini", 750000, 75000, 4500000),
  "gpt-5.2": entry("GPT-5.2", 1750000, 175000, 14000000),
  "claude-sonnet-5-5": entry("Claude Sonnet 5.5", 2000000, 100000, 10000000),
  "claude-opus-5-5": entry("Claude Opus 5.5", 4000000, 200000, 20000000),
  "claude-haiku-5-5": entry(
    "Claude Haiku 5.5",
    500000,
    50000,
    2500000,
    "Estimates use long-context rates",
  ),
  "claude-fable-5-2": entry("Claude Fable 5.2", 8000000, 200000, 40000000),
  "claude-fable-5-1": entry("Claude Fable 5.1", 10000000, 250000, 50000000),
  "claude-fable-5": entry("Claude Fable 5", 10000000, 1000000, 50000000),
  "claude-mythos-5-2": entry("Claude Mythos 5.2", 8000000, 200000, 40000000),
  "claude-mythos-5-1": entry("Claude Mythos 5.1", 10000000, 250000, 50000000),
  "claude-mythos-5": entry("Claude Mythos 5", 10000000, 1000000, 50000000),
  "claude-opus-5": entry("Claude Opus 5", 5000000, 500000, 25000000),
  "claude-opus-4-8": entry("Claude Opus 4.8", 5000000, 500000, 25000000),
  "claude-opus-4-7": entry("Claude Opus 4.7", 5000000, 500000, 25000000),
  "claude-opus-4-6": entry("Claude Opus 4.6", 5000000, 500000, 25000000),
  "claude-sonnet-5": entry("Claude Sonnet 5", 2000000, 200000, 10000000),
  "claude-sonnet-4-6": entry("Claude Sonnet 4.6", 3000000, 300000, 15000000),
  "claude-haiku-4-5-20251001": entry(
    "Claude Haiku 4.5",
    1000000,
    100000,
    5000000,
  ),
  "gemini-4-hydrogen": entry("Gemini 4 Hydrogen", 1500000, 75000, 7500000),
  "gemini-4-carbon": entry("Gemini 4 Carbon", 2000000, 100000, 10000000),
  "gemini-4-argon": entry("Gemini 4 Argon", 2000000, 100000, 10000000),
  "gemini-4-neon": entry("Gemini 4 Neon", 3000000, 150000, 15000000),
  "gemini-3.8-flash": entry("Gemini 3.8 Flash", 750000, 75000, 3750000),
  "gemini-3.6-flash": entry("Gemini 3.6 Flash", 750000, 75000, 3750000),
  "gemini-3.5-flash-lite": entry(
    "Gemini 3.5 Flash-Lite",
    300000,
    30000,
    2500000,
  ),
  "gemini-3.1-flash-lite": entry(
    "Gemini 3.1 Flash-Lite",
    250000,
    25000,
    1500000,
  ),
  "gemini-3.1-pro-preview": entry(
    "Gemini 3.1 Pro Preview",
    4000000,
    400000,
    18000000,
    "Estimates use long-context rates",
  ),
  "gemini-3-flash-preview": entry(
    "Gemini 3 Flash Preview",
    500000,
    50000,
    3000000,
  ),
  "gemini-2.5-flash-lite": entry(
    "Gemini 2.5 Flash-Lite",
    100000,
    10000,
    400000,
  ),
} as const;
export type ModelId = keyof typeof MODELS;
// Keep the original rates available for historical run snapshots.
export const currentModel = <T>(value: T) =>
  value === "gemini-4-argon" ? ("gemini-4-carbon" as const) : value;
export const MODEL_IDS = Object.keys(MODELS).filter(
  (id) => currentModel(id) === id,
) as [ModelId, ...ModelId[]];
export const DEFAULT_MODEL: ModelId = "gpt-6.2-sol";
export const runModel = (model: ModelId = DEFAULT_MODEL): ModelId =>
  currentModel(model);

export function modelRates(model: ModelId, now = Date.now()) {
  const price = MODELS[model];
  // Published introductory prices expire without requiring a catalog release.
  const increase = ["gemini-4-carbon", "gemini-4-argon"].includes(model)
    ? "2026-12-01T00:00:00Z"
    : ["gemini-3.8-flash", "gemini-3.6-flash"].includes(model)
      ? "2027-01-01T00:00:00Z"
      : undefined;
  const multiplier = increase && now >= Date.parse(increase) ? 2 : 1;
  return {
    ...price,
    input: price.input * multiplier,
    cached: price.cached * multiplier,
    output: price.output * multiplier,
  };
}
export function modelPrice(model: ModelId = DEFAULT_MODEL, now = Date.now()) {
  const price = modelRates(model, now);
  return {
    version: `${model}-standard-2026-11-29-${price.input}-${price.cached}-${price.output}`,
    source:
      modelProvider(model) === "google"
        ? "https://aistudio.google.com/docs/pricing"
        : modelProvider(model) === "anthropic"
          ? "https://platform.claude.com/docs/en/about-claude/pricing"
          : `https://developers.openai.com/api/docs/models/${model}`,
    model,
    ...(price.pricingNote ? { pricingNote: price.pricingNote } : {}),
    inputMicrosPerMillion: price.input,
    cachedInputMicrosPerMillion: price.cached,
    outputMicrosPerMillion: price.output,
  };
}
export const PROVIDERS = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
} as const;
export type ProviderId = keyof typeof PROVIDERS;
/** "an OpenAI key" or "a Google key", to read in a sentence. */
export const providerKeyName = (provider: ProviderId) =>
  `${/^[AEIOU]/.test(PROVIDERS[provider]) ? "an" : "a"} ${PROVIDERS[provider]} key`;
export function modelProvider(model: string = DEFAULT_MODEL): ProviderId {
  return model.startsWith("gemini-")
    ? "google"
    : model.startsWith("claude-")
      ? "anthropic"
      : "openai";
}

// Compatibility is independent of whether this server offers credits today.
export function supportsCredits(model?: string, execution?: string) {
  return modelProvider(model) === "anthropic" && execution !== "local_worker";
}

/** The model Lux picks for each provider, in the order Lux prefers them. */
export const PREFERRED_MODELS: [ProviderId, ModelId][] = [
  ["openai", DEFAULT_MODEL],
  ["anthropic", "claude-sonnet-5-5"],
  ["google", "gemini-4-carbon"],
];

/** The first of these providers with an allowed model, and which model. */
export function preferredModel(
  providers: ProviderId[],
  allowed: readonly ModelId[],
): ModelId | undefined {
  for (const provider of providers) {
    const preferred = PREFERRED_MODELS.find(([id]) => id === provider)?.[1];
    const choice =
      preferred && allowed.includes(preferred)
        ? preferred
        : allowed.find((id) => modelProvider(id) === provider);
    if (choice) return choice;
  }
  return undefined;
}

/** The model for a private repository when the default can't read one. */
export function privateRepositoryModel(
  model: ModelId,
  keys: { provider: ProviderId }[] = [],
  allowed: readonly ModelId[] = MODEL_IDS,
): ModelId {
  if (modelProvider(model) !== "google") return model;
  const readers = PREFERRED_MODELS.map(([provider]) => provider).filter(
    (provider) => provider !== "google",
  );
  const paid = readers.filter((provider) =>
    keys.some((key) => key.provider === provider),
  );
  return preferredModel([...paid, ...readers], allowed) ?? model;
}
