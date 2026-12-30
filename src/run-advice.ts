import { MAX_RUN_MINUTES } from "./run-limits.ts";
import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  modelProvider,
  modelRates,
  runModel,
  type ModelId,
  type ProviderId,
} from "./models.ts";
import { DEFAULT_TEST } from "./test-defaults.ts";

// What a run needs to have a fair chance of finding a bug. The dialog, the API
// and MCP all read it here. It only warns: every setting can still be saved.

/** The least a bug hunt should get. New agents start with twice this time. */
export const RECOMMENDED_MINUTES = 60;

// Saved billing keys belong to one provider, so each has its own model here.
const RECOMMENDED: Record<ProviderId, ModelId> = {
  openai: "gpt-6.2-sol",
  anthropic: "claude-sonnet-5-5",
  google: "gemini-4-neon",
};
const STRONGER: readonly ModelId[] = [
  "claude-opus-5-5",
  "gemini-4-carbon",
  "claude-fable-5-2",
  "gpt-6.2-astra",
];
const SMALL: readonly ModelId[] = [
  "claude-haiku-5-5",
  "gpt-6-luna",
  "gemini-3.8-flash",
  "gpt-5.6-luna",
  "gpt-5.4-mini",
  "claude-haiku-4-5-20251001",
  "gemini-4-hydrogen",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3-flash-preview",
  "gemini-2.5-flash-lite",
];

export type ModelGroup = "recommended" | "stronger" | "small" | "older";
export function modelGroup(model: ModelId): ModelGroup {
  if (Object.values(RECOMMENDED).includes(model)) return "recommended";
  if (STRONGER.includes(model)) return "stronger";
  return SMALL.includes(model) ? "small" : "older";
}

/** The models of a group, in the order people should see them. */
export const modelsInGroup = (group: ModelGroup): readonly ModelId[] =>
  group === "recommended"
    ? Object.values(RECOMMENDED)
    : group === "stronger"
      ? STRONGER
      : group === "small"
        ? SMALL
        : MODEL_IDS.filter((model) => modelGroup(model) === "older");

/** The default cost limit, scaled by the model's price and rounded up to 50 cents. */
export function suggestedCostCents(model: ModelId, now = Date.now()) {
  const scale =
    modelRates(model, now).input / modelRates(DEFAULT_MODEL, now).input;
  return Math.ceil((DEFAULT_TEST.maxCostCents * scale) / 50) * 50;
}

function recommendedModel(model: ModelId, allowed: readonly ModelId[]) {
  if (modelGroup(model) !== "small") return model;
  return (
    [
      RECOMMENDED[modelProvider(model)],
      ...modelsInGroup("recommended"),
      ...allowed.filter((id) => modelGroup(id) !== "small"),
    ].find((id) => allowed.includes(id)) ?? model
  );
}

export type RunSettings = {
  model?: ModelId;
  maxMinutes: number;
  // Agents saved before cost limits existed have none.
  maxCostCents?: number;
};
export type SettingsAdvice = {
  warnings: {
    setting: "model" | "maxMinutes" | "maxCostCents";
    message: string;
  }[];
  /** The settings to use instead. Values that are fine stay as they are. */
  recommended: { model: ModelId; maxMinutes: number; maxCostCents?: number };
};

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Why these settings may miss bugs, or undefined when they are fine. */
export function settingsAdvice(
  settings: RunSettings,
  allowed: readonly ModelId[] = MODEL_IDS,
  now = Date.now(),
): SettingsAdvice | undefined {
  const model = runModel(settings.model);
  const better = recommendedModel(model, allowed);
  const cost = settings.maxCostCents;
  const warnings: SettingsAdvice["warnings"] = [];
  if (better !== model)
    warnings.push({
      setting: "model",
      message: `${MODELS[model].name} is a small model. Use it for one specific check.`,
    });
  if (settings.maxMinutes < RECOMMENDED_MINUTES)
    warnings.push({
      setting: "maxMinutes",
      message: `${settings.maxMinutes} min may run out before Lux finds a bug.`,
    });
  if (cost !== undefined && cost < suggestedCostCents(model, now))
    warnings.push({
      setting: "maxCostCents",
      message: `${dollars(cost)} may run out before Lux finds a bug.`,
    });
  if (!warnings.length) return;
  return {
    warnings,
    recommended: {
      model: better,
      maxMinutes: Math.min(
        MAX_RUN_MINUTES,
        Math.max(RECOMMENDED_MINUTES, settings.maxMinutes),
      ),
      ...(cost === undefined
        ? {}
        : { maxCostCents: Math.max(suggestedCostCents(better, now), cost) }),
    },
  };
}

const changes = (settings: RunSettings, advice: SettingsAdvice) =>
  [
    advice.recommended.model !== runModel(settings.model) &&
      MODELS[advice.recommended.model].name,
    advice.recommended.maxMinutes !== settings.maxMinutes &&
      `${advice.recommended.maxMinutes} min`,
    advice.recommended.maxCostCents !== settings.maxCostCents &&
      dollars(advice.recommended.maxCostCents!),
  ]
    .filter(Boolean)
    .join(", ");

/** The advice in as few sentences as it takes. */
export function describeAdvice(settings: RunSettings, advice: SettingsAdvice) {
  const low = advice.warnings.filter(({ setting }) => setting !== "model");
  return {
    lines: [
      ...advice.warnings
        .filter(({ setting }) => setting === "model")
        .map(({ message }) => message),
      ...(low.length === 2
        ? [
            `${settings.maxMinutes} min and ${dollars(settings.maxCostCents!)} may run out before Lux finds a bug.`,
          ]
        : low.map(({ message }) => message)),
    ],
    recommended: `Recommended: ${changes(settings, advice)}`,
  };
}
