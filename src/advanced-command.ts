import { acceptedModel, commandWords } from "./model-command.ts";
// Shared by web, chat and CLI. API handlers remain the owners of validation,
// authorization, admission and transitions; commands only describe requests.
export type AdvancedRequest = { method: string; path: string; body?: unknown };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const object = (text: string) => {
  const value = JSON.parse(text);
  if (!value || Array.isArray(value) || typeof value !== "object")
    throw Error("Supply a JSON object.");
  return value as Record<string, unknown>;
};
export function parseAdvancedCommand(text: string): AdvancedRequest | null {
  if (text.length > 100000) throw Error("Command is too long.");
  const value = text.trim();
  if (/^(?:models|model|default-model|config)(?:\s|$)/i.test(value)) {
    const words = commandWords(value);
    const command = words[0]!.toLowerCase();
    if (command === "config" && words.length === 1) return null;
    if (command === "models") {
      if (words.length !== 1)
        throw Error("Use models to list accepted model IDs.");
      return { method: "GET", path: "/models" };
    }
    if (command === "default-model" || command === "config") {
      let model: string | undefined;
      let reset = false;
      if (command === "config") {
        if (
          words[2] !== "default-model" ||
          !["get", "set", "unset"].includes(words[1] || "") ||
          words.length !== (words[1] === "set" ? 4 : 3)
        )
          throw Error("Use config get|set|unset default-model [model].");
        model = words[1] === "set" ? words[3] : undefined;
        reset = words[1] === "unset";
      } else {
        if (words.length > 2)
          throw Error("Use default-model [model or reset].");
        model = words[1];
        reset = model === "reset";
      }
      return reset || model
        ? {
            method: "PATCH",
            path: "/account/launch-defaults",
            body: { model: reset ? null : acceptedModel(model!) },
          }
        : { method: "GET", path: "/account/launch-defaults" };
    }
    const choice = modelSelection(words);
    if (!uuid.test(choice.reference)) return null;
    return {
      method: choice.model ? "PATCH" : "GET",
      path: `/agents/${choice.reference}`,
      ...(choice.model ? { body: { model: choice.model } } : {}),
    };
  }
  if (/^launch(?:\s|$)/i.test(value)) {
    const match = value.match(/^launch\s+(\S+)(?:\s+([\s\S]+))?$/i);
    if (!match) throw Error("Use launch <URL> [agent settings as JSON].");
    const url = new URL(match[1]!.replace(/^<|>$/g, ""));
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw Error(
        "Use an HTTP(S) URL without credentials, query, or fragment.",
      );
    const settings = match[2]?.startsWith("--")
      ? (() => {
          const flags = commandWords(match[2]);
          if (flags.length !== 2 || flags[0] !== "--model")
            throw Error(
              "Use launch <URL> --model <model> or launch <URL> [JSON].",
            );
          return { model: acceptedModel(flags[1]!) };
        })()
      : match[2]
        ? object(match[2])
        : {};
    return {
      method: "POST",
      path: "/setup",
      body: {
        project: { origin: url.origin },
        agent: { name: url.hostname, ...settings },
        start: true,
        reuseProject: true,
      },
    };
  }
  if (/^api(?:\s|$)/i.test(value)) {
    const match = value.match(
      /^api\s+(GET|POST|PUT|PATCH|DELETE)\s+(\S+)(?:\s+([\s\S]+))?$/i,
    );
    if (!match) throw Error("Use api METHOD /path [JSON].");
    const [, rawMethod, path, data] = match;
    // Reject normalization tricks before URL parsing or attaching credentials.
    if (
      !path ||
      !/^\/(?:[A-Za-z0-9_-]+\/?)*$/.test(path) ||
      path.startsWith("//")
    )
      throw Error("Use an API path such as /agents.");
    const method = rawMethod!.toUpperCase();
    if (method === "GET" && data) throw Error("GET does not accept a body.");
    return { method, path, ...(data ? { body: object(data) } : {}) };
  }
  if (/^run(?:\s|$)/i.test(value)) {
    const reference = value.slice(3).trim();
    if (!reference) throw Error("Use run <agent name or ID>.");
    if (uuid.test(reference))
      return { method: "POST", path: `/agents/${reference}/runs`, body: {} };
    return null;
  }
  return null;
}
export async function resolveAdvancedCommand(
  text: string,
  agents: (name: string) => Promise<{ id: string; name: string }[]>,
): Promise<AdvancedRequest | null> {
  const parsed = parseAdvancedCommand(text);
  if (parsed) return parsed;
  const isModel = /^model\s/i.test(text.trim());
  if (!isModel && !/^run\s/i.test(text.trim())) return null;
  const choice = isModel ? modelSelection(commandWords(text)) : undefined;
  const name = (
    choice ? choice.reference : text.trim().slice(3).trim()
  ).toLowerCase();
  const matches = (await agents(name)).filter(
    (agent) => agent.name.toLowerCase() === name,
  );
  if (!matches.length)
    throw Error("Agent not found. Use its saved name or ID.");
  if (matches.length !== 1)
    throw Error("Agent name is ambiguous. Use a unique agent ID.");
  return choice
    ? {
        method: choice.model ? "PATCH" : "GET",
        path: `/agents/${matches[0]!.id}`,
        ...(choice.model ? { body: { model: choice.model } } : {}),
      }
    : { method: "POST", path: `/agents/${matches[0]!.id}/runs`, body: {} };
}

export function normalizeSlackCommand(text: string) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/<(https?:\/\/[^>|]+)(?:\|[^>]+)?>/g, "$1");
}

function modelSelection(words: string[]) {
  if (words.length < 2) throw Error('Use model "agent name or ID" [model].');
  const model = words.length > 2 ? acceptedModel(words.at(-1)!) : undefined;
  const reference = (model ? words.slice(1, -1).join(" ") : words[1]!).trim();
  if (!reference || reference.length > 200)
    throw Error("Supply an agent name or ID of at most 200 characters.");
  return { reference, model };
}
