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
    return {
      method: "POST",
      path: "/setup",
      body: {
        project: { origin: url.origin },
        agent: { name: url.hostname, ...(match[2] ? object(match[2]) : {}) },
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
  if (parsed || !/^run\s/i.test(text.trim())) return parsed;
  const name = text.trim().slice(3).trim().toLowerCase();
  const matches = (await agents(name)).filter(
    (agent) => agent.name.toLowerCase() === name,
  );
  if (!matches.length)
    throw Error("Agent not found. Use its saved name or ID.");
  if (matches.length !== 1)
    throw Error("Agent name is ambiguous. Use a unique agent ID.");
  return { method: "POST", path: `/agents/${matches[0]!.id}/runs`, body: {} };
}

export function normalizeSlackCommand(text: string) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/<(https?:\/\/[^>|]+)(?:\|[^>]+)?>/g, "$1");
}
