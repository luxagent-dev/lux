import { acceptedModel, commandWords } from "./model-command.ts";
import {
  commandTarget,
  typedAddress,
  typedAddressMessage,
  wholeRepositoryMessage,
} from "./repository-address.ts";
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
export function parseAdvancedCommand(
  text: string,
  acceptsLaunchHost?: (host: string) => boolean,
): AdvancedRequest | null {
  if (text.length > 100000) throw Error("Command is too long.");
  const value = text.trim();
  if (/^(?:keys|key|default-key)(?:\s|$)/i.test(value)) {
    const words = commandWords(value);
    const command = words[0]!.toLowerCase();
    if (command === "keys") {
      if (words.length !== 1)
        throw Error("Use keys to list saved billing accounts.");
      return { method: "GET", path: "/account/provider-keys" };
    }
    if (command === "default-key") {
      if (
        words.length !== 3 ||
        !["openai", "anthropic", "google"].includes(words[1]!)
      )
        throw Error("Use default-key <openai|anthropic|google> <key alias>.");
      return {
        method: "PUT",
        path: "/account/provider-key-default",
        body: { provider: words[1], id: keyAlias(words[2]!) },
      };
    }
    const choice = keySelection(words);
    if (!uuid.test(choice.reference)) return null;
    return {
      method: "PATCH",
      path: `/agents/${choice.reference}`,
      body: { providerKeyId: choice.id },
    };
  }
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
    const url = typedAddress(match[1]!);
    if (!url || (acceptsLaunchHost && !acceptsLaunchHost(url.hostname)))
      throw Error(typedAddressMessage);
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
    const target = commandTarget(url);
    if (!target) throw Error(wholeRepositoryMessage);
    const { origin, ...agent } = target;
    const settings = match[2]?.startsWith("--")
      ? (() => {
          const flags = commandWords(match[2]);
          const settings: Record<string, unknown> = {};
          for (let i = 0; i < flags.length; i += 2) {
            const flag = flags[i],
              v = flags[i + 1];
            if (!v || !["--model", "--key"].includes(flag!))
              throw Error(
                "Use launch <URL> [--model <model>] [--key <key alias>] or launch <URL> [JSON].",
              );
            const field = flag === "--model" ? "model" : "providerKeyId";
            if (settings[field] !== undefined)
              throw Error(`Supply ${flag} once.`);
            settings[field] =
              flag === "--model" ? acceptedModel(v) : keyAlias(v);
          }
          return settings;
        })()
      : match[2]
        ? object(match[2])
        : {};
    return {
      method: "POST",
      path: "/setup",
      body: {
        project: { origin },
        agent: { ...agent, ...settings },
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
    // Require separators so a segment cannot be split across repetitions.
    if (!path || !/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?)?$/.test(path))
      throw Error("Use an API path such as /agents.");
    const method = rawMethod!.toUpperCase();
    if (method === "GET" && data) throw Error("GET does not accept a body.");
    return { method, path, ...(data ? { body: object(data) } : {}) };
  }
  if (/^run\s/i.test(value)) {
    const choice = runSelection(commandWords(value));
    if (uuid.test(choice.reference))
      return {
        method: "POST",
        path: `/agents/${choice.reference}/runs`,
        body: choice.body,
      };
    return null;
  }
  return null;
}
export async function resolveAdvancedCommand(
  text: string,
  agents: (name: string) => Promise<{ id: string; name: string }[]>,
  options: {
    showsScheduleChanges?: boolean;
    acceptsLaunchHost?: (host: string) => boolean;
  } = {},
): Promise<AdvancedRequest | null> {
  const parsed = parseAdvancedCommand(text, options.acceptsLaunchHost);
  // Web and chat commands show only the error message, not the list to review.
  if (
    !options.showsScheduleChanges &&
    parsed?.method === "PATCH" &&
    /^\/(?:v1\/)?account\/launch-defaults\/?$/.test(parsed.path) &&
    parsed.body &&
    typeof parsed.body === "object" &&
    "confirmScheduleChanges" in parsed.body
  )
    throw Error(
      "Use the API or CLI to confirm the switch from Lux credits to a provider key.",
    );
  if (parsed) return parsed;
  const command = text.trim().split(/\s/, 1)[0]?.toLowerCase();
  const isModel = command === "model",
    isKey = command === "key";
  if (!isModel && !isKey && command !== "run") return null;
  const choice = isModel
    ? modelSelection(commandWords(text))
    : isKey
      ? keySelection(commandWords(text))
      : runSelection(commandWords(text));
  const name = choice.reference.toLowerCase();
  const matches = (await agents(name)).filter(
    (agent) => agent.name.toLowerCase() === name,
  );
  if (!matches.length)
    throw Error("Agent not found. Use its saved name or ID.");
  if (matches.length !== 1)
    throw Error("Agent name is ambiguous. Use a unique agent ID.");
  if (isModel) {
    const model = (choice as ReturnType<typeof modelSelection>).model;
    return {
      method: model ? "PATCH" : "GET",
      path: `/agents/${matches[0]!.id}`,
      ...(model ? { body: { model } } : {}),
    };
  }
  if (isKey)
    return {
      method: "PATCH",
      path: `/agents/${matches[0]!.id}`,
      body: { providerKeyId: (choice as ReturnType<typeof keySelection>).id },
    };
  return {
    method: "POST",
    path: `/agents/${matches[0]!.id}/runs`,
    body: (choice as ReturnType<typeof runSelection>).body,
  };
}

export function normalizeSlackCommand(text: string) {
  return (
    text
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      // Slack can add a scheme to a file name or version. Check a matching
      // bare label, but keep the link's protocol and port for real sites.
      .replace(
        /^(\s*(?:launch|create)\s+)<(https?:\/\/[^>|]+)\|([^>\s]+)>/i,
        (_, command: string, link: string, label: string) => {
          const url = URL.parse(link);
          const bare = url && URL.parse(`${url.protocol}//${label}`);
          if (bare && bare.href === url.href) {
            const withoutPort = label.replace(
              /^([^:/?#]+):\d+(?=[/?#]|$)/,
              "$1",
            );
            if (!typedAddress(withoutPort)) return command + label;
          }
          return command + link;
        },
      )
      .replace(/<(https?:\/\/[^>|]+)(?:\|[^>]+)?>/g, "$1")
  );
}

function modelSelection(words: string[]) {
  if (words.length < 2) throw Error('Use model "agent name or ID" [model].');
  const model = words.length > 2 ? acceptedModel(words.at(-1)!) : undefined;
  const reference = (model ? words.slice(1, -1).join(" ") : words[1]!).trim();
  if (!reference || reference.length > 200)
    throw Error("Supply an agent name or ID of at most 200 characters.");
  return { reference, model };
}

function keyAlias(value: string) {
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(value))
    throw Error("Use a saved key alias, such as acme.");
  return value;
}
function keySelection(words: string[]) {
  if (words.length < 3)
    throw Error('Use key "agent name or ID" <key alias or reset>.');
  return {
    reference: words.slice(1, -1).join(" "),
    id: words.at(-1) === "reset" ? null : keyAlias(words.at(-1)!),
  };
}
function runSelection(words: string[]) {
  const flag = words.indexOf("--key");
  if (flag < 0) return { reference: words.slice(1).join(" "), body: {} };
  if (flag < 2 || flag !== words.length - 2)
    throw Error(
      'Use run "agent name or ID" [--key <key alias>]. Supply --key once.',
    );
  return {
    reference: words.slice(1, flag).join(" "),
    body: { providerKeyId: keyAlias(words[flag + 1]!) },
  };
}
