import { unseal } from "./secrets.ts";

// A callback returns from the provider without the original query. Read the
// same sealed state as the provider handler, then check the current grant
// again before the handler is allowed to exchange a code or store anything.
export function integrationRequest(
  request: Request,
  cookie: (name: string) => string | undefined,
) {
  const url = new URL(request.url);
  const route = url.pathname.match(
    /^\/api\/integrations\/(github|linear|notifications\/(slack|discord))\/(setup|callback)$/,
  );
  if (!route) return request;
  const [name, context] =
    route[1] === "github"
      ? (["lux_github_install", "github-install-state"] as const)
      : route[1] === "linear"
        ? (["lux_linear_oauth", "linear-oauth-state"] as const)
        : ([`lux_chat_${route[2]}_oauth`, "chat-oauth-state"] as const);
  const value = cookie(name);
  if (!value) return request;
  try {
    const data = JSON.parse(unseal(value, context));
    if (
      typeof data.owner !== "string" ||
      !data.state ||
      data.state !== url.searchParams.get("state") ||
      !(data.expires > Date.now())
    )
      return request;
    const headers = new Headers(request.headers);
    headers.set("x-lux-workspace", data.owner);
    return new Request(url, { headers });
  } catch {
    // The provider handler reports its usual missing or expired state error.
    return request;
  }
}

export function connectionDestination(destination: URL, slug: string) {
  const section = destination.hash.slice(1);
  if (section === "reviews" || section === "checks" || section === "agents") {
    destination.pathname = "/" + slug + "/" + section;
    destination.hash = "";
  } else destination.pathname = "/" + slug + "/agents";
  return destination;
}
