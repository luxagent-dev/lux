export const MODEL_IDS = [
  "gpt-6.2-sol",
  "claude-sonnet-5-5",
  "gemini-4-hydrogen",
  "gpt-6-luna",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
] as const;
export type ModelId = (typeof MODEL_IDS)[number];
export const DEFAULT_MODEL: ModelId = "gpt-6.2-sol";

// Standard rates per million tokens. Each run saves its own price snapshot.
export const MODELS = {
  "gemini-4-hydrogen": {
    name: "Gemini 4 Hydrogen",
    input: 1500000,
    cached: 75000,
    output: 7500000,
  },
  "claude-sonnet-5-5": {
    name: "Claude Sonnet 5.5",
    input: 2000000,
    cached: 100000,
    output: 10000000,
  },
  "gpt-6.2-sol": {
    name: "GPT-6.2 Sol",
    input: 2000000,
    cached: 100000,
    output: 10000000,
  },
  "gpt-6-luna": {
    name: "GPT-6 Luna",
    input: 100000,
    cached: 10000,
    output: 500000,
  },
  "gpt-6.1-sol": {
    name: "GPT-6.1 Sol",
    input: 2000000,
    cached: 100000,
    output: 10000000,
  },
  "gpt-6.1-terra": {
    name: "GPT-6.1 Terra",
    input: 1000000,
    cached: 50000,
    output: 5000000,
  },
} satisfies Record<
  ModelId,
  { name: string; input: number; cached: number; output: number }
>;

export function modelPrice(model: ModelId = DEFAULT_MODEL) {
  const price = MODELS[model];
  return {
    version: `${model}-standard-${modelProvider(model) !== "openai" ? "2026-11-28" : model === "gpt-6.2-sol" ? "2026-11-18" : "2026-10-27"}`,
    source:
      modelProvider(model) === "google"
        ? "https://aistudio.google.com/docs/pricing"
        : modelProvider(model) === "anthropic"
          ? "https://platform.claude.com/docs/en/about-claude/pricing"
          : `https://developers.openai.com/api/docs/models/${model}`,
    model,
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
export function modelProvider(model: string = DEFAULT_MODEL): ProviderId {
  return model.startsWith("gemini-")
    ? "google"
    : model.startsWith("claude-")
      ? "anthropic"
      : "openai";
}
