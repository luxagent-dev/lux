import {
  runModel,
  currentModel,
  MODELS,
  PROVIDERS,
  modelProvider,
  type ModelId,
} from "./models.ts";

export function acceptedModel(value: string): ModelId {
  const normalized = value.trim().toLowerCase();
  const id = (Object.keys(MODELS) as ModelId[]).find(
    (id) => id === normalized || MODELS[id].name.toLowerCase() === normalized,
  );
  if (!id) throw Error("Unknown model. Run models to see accepted model IDs.");
  return currentModel(id);
}

// Double quotes preserve agent and model names in chat and the web command box.
export function commandWords(text: string) {
  const words: string[] = [];
  let rest = text.trim();
  while (rest) {
    const part = rest.startsWith('"')
      ? /^"(?:[^"\\]|\\.)*"/.exec(rest)
      : /^[^\s"]+/.exec(rest);
    if (!part || (rest[part[0].length] && !/^\s/.test(rest[part[0].length]!)))
      throw Error("Close quoted names and separate arguments with spaces.");
    words.push(rest.startsWith('"') ? JSON.parse(part[0]) : part[0]);
    rest = rest.slice(part[0].length).trimStart();
  }
  return words;
}

export function modelCommandResult(
  path: string,
  data: unknown,
): string | undefined {
  if (path === "/models") {
    const catalog = data as { models: { id: string; provider: string }[] };
    return Object.entries(PROVIDERS)
      .map(([provider, name]) => {
        const models = catalog.models.filter(
          (model) => model.provider === provider,
        );
        return models.length
          ? `${name}\n${models.map((model) => model.id).join("\n")}`
          : "";
      })
      .filter(Boolean)
      .join("\n\n");
  }
  if (path === "/account/launch-defaults") {
    const { model } = data as { model?: ModelId };
    if (!model)
      return "No default model chosen. New agents use a model that your keys or Lux credits can pay for.";
    return `Default model for new agents: ${MODELS[model]?.name || model} (${PROVIDERS[modelProvider(model)]}).`;
  }
  if (/^\/agents\/[^/]+$/.test(path)) {
    const agent = data as { name?: string; model?: ModelId };
    if (!agent.name) return;
    const model = runModel(agent.model);
    return `${agent.name}: ${MODELS[model]?.name || model} for future runs.`;
  }
}
