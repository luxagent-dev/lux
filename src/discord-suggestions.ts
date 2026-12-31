import { targetName } from "./repository-address.ts";
import * as z from "zod";
import { safeText } from "./discord-text.ts";
import type { LuxDiscordAPI } from "./discord-commands.ts";

// Discord asks for suggestions on every keystroke. Each answer is one bounded,
// owner-scoped read through the public API, and fails closed to no choices.
export type SuggestionChoice = { name: string; value: string };
const providers = ["openai", "anthropic", "google"] as const;
const providerNames: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
};
const suggestionOptions: Record<string, Record<string, "agent" | "key">> = {
  run: { agent: "agent", key: "key" },
  key: { agent: "agent", key: "key" },
  model: { agent: "agent" },
  "default-key": { key: "key" },
  launch: { key: "key" },
};
export function suggestionKind(subcommand: string, option: string) {
  return suggestionOptions[subcommand]?.[option] || null;
}
export const suggestionRequestSchema = z
  .object({
    subcommand: z.enum(Object.keys(suggestionOptions) as [string]),
    option: z.enum(["agent", "key"]),
    query: z.string().max(200),
    provider: z.enum(providers).nullable().optional(),
  })
  .strict()
  .refine((value) => suggestionKind(value.subcommand, value.option), {
    message: "This option has no suggestions.",
  });
export type SuggestionRequest = z.infer<typeof suggestionRequestSchema>;
export const suggestionChoicesSchema = z
  .array(
    z
      .object({
        name: z.string().min(1).max(100),
        value: z.string().min(1).max(100),
      })
      .strict(),
  )
  .max(25);

type AgentSummary = {
  id: string;
  name: string;
  createdAt?: string;
  lastRunAt?: number;
  projectOrigin?: string;
  latestRun?: { state: string; createdAt?: string };
};
type KeySummary = {
  provider: string;
  id: string;
  name: string;
  isDefault?: boolean;
};

const limit = 25;
const nameLimit = 100;
// Keep the end of a label (site and result) and shorten the leading name.
function label(lead: string, rest: string[]) {
  const suffix = rest
    .filter(Boolean)
    .map((part) => ` · ${part}`)
    .join("");
  const room = nameLimit - suffix.length;
  if (room < 12) return truncate(lead + suffix, nameLimit);
  return truncate(lead, room) + suffix;
}
function truncate(value: string, max: number) {
  const text = safeText(value).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
function host(origin?: string) {
  try {
    return origin ? targetName(origin).toLowerCase() : "";
  } catch {
    return "";
  }
}
function result(state?: string) {
  if (!state) return "Never run";
  const words = state.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
function recency(agent: AgentSummary) {
  return Math.max(
    Date.parse(agent.latestRun?.createdAt || "") || 0,
    agent.lastRunAt || 0,
    Date.parse(agent.createdAt || "") || 0,
  );
}

export async function discordSuggestions(
  api: Pick<LuxDiscordAPI, "request">,
  input: SuggestionRequest,
  signal?: AbortSignal,
): Promise<SuggestionChoice[]> {
  const query = input.query.trim().toLowerCase().slice(0, 200);
  if (suggestionKind(input.subcommand, input.option) === "agent") {
    // A dotted query is a site, which agent search does not index; match it
    // against the newest agents instead of making a second read.
    const site = /[./]/.test(query);
    const { items } = await api.request<{ items: AgentSummary[] }>(
      "/history/search",
      "POST",
      {
        kind: "agent",
        pageSize: limit,
        ...(query && !site ? { search: query } : {}),
      },
      undefined,
      undefined,
      signal,
    );
    return items
      .filter((agent) => !site || host(agent.projectOrigin).includes(query))
      .sort((a, b) => recency(b) - recency(a))
      .slice(0, limit)
      .map((agent) => ({
        name: label(agent.name, [
          host(agent.projectOrigin),
          result(agent.latestRun?.state),
        ]),
        value: agent.id,
      }));
  }
  const { keys } = await api.request<{ keys: KeySummary[] }>(
    "/account/provider-keys",
    "GET",
    undefined,
    undefined,
    undefined,
    signal,
  );
  const reset =
    input.subcommand === "key" &&
    (!query || "reset provider default".includes(query))
      ? [{ name: "reset · Use the provider default", value: "reset" }]
      : [];
  const matches = keys
    .filter((key) => !input.provider || key.provider === input.provider)
    .filter(
      (key) =>
        !query ||
        `${key.id} ${key.name} ${key.provider} ${providerNames[key.provider] || ""}`
          .toLowerCase()
          .includes(query),
    )
    .map((key) => ({
      name: label(key.id, [
        providerNames[key.provider] || key.provider,
        key.name === key.id ? "" : key.name,
        key.isDefault ? "default" : "",
      ]),
      value: key.id,
    }));
  return [...reset, ...matches].slice(0, limit);
}

// Discord drops suggestions that take longer than three seconds. Answer with
// no choices on failure or delay so the person can still type a value.
export async function autocompleteChoices(
  load: (signal: AbortSignal) => Promise<SuggestionChoice[]>,
  report: (error: unknown) => void,
  timeout = 2500,
): Promise<SuggestionChoice[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  // Loading -> settled: success/failure clears the timer; deadline aborts the
  // read before returning empty choices. Late reads cannot keep buying work.
  try {
    return suggestionChoicesSchema.parse(
      await Promise.race([
        load(controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error("Suggestions took too long.");
            controller.abort(error);
            reject(error);
          }, timeout);
        }),
      ]),
    );
  } catch (error) {
    report(error);
    return [];
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
