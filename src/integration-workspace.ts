import { githubFixesPage } from "./github-fixes.ts";
import * as z from "zod";
import { randomBytes } from "node:crypto";
import { UserError } from "./user-error.ts";
import { seal, unseal } from "./secrets.ts";

export class ConnectionRestart extends UserError {
  constructor() {
    super("Connection expired. Start again.");
  }
}

// An OAuth return may select a project, never supply an arbitrary URL.
export function fixSettingsProject(target?: string | null) {
  if (!target?.startsWith("fixes-")) return;
  return z.uuid().safeParse(target.slice(6)).data;
}

// A restart can return to a record without selecting a deployment agent.
export const githubRestartPage = z.union([
  z.object({ kind: z.enum(["agent", "finding"]), id: z.string().uuid() }),
  z.object({ kind: z.literal("agents") }),
]);

// Each tab gets its own return address from the provider. The address only
// selects a page. Completing a connection requires the matching cookie
// and a current workspace grant.
export function connectionState(
  provider: "github" | "linear",
  owner: string,
  actor: string,
  {
    returnTo = "",
    agentId,
    findingId,
    restart,
    fixes,
  }: {
    returnTo?: string;
    agentId?: string;
    findingId?: string;
    restart?: z.infer<typeof githubRestartPage>;
    fixes?: z.infer<typeof githubFixesPage>;
  },
) {
  return Buffer.from(
    seal(
      JSON.stringify({
        owner,
        actor,
        returnTo,
        agentId,
        findingId,
        restart,
        fixes,
        nonce: randomBytes(32).toString("base64url"),
      }),
      provider + "-return",
    ),
    "base64",
  ).toString("base64url");
}

export function connectionReturn(
  provider: "github" | "linear",
  state: string | null,
  workspace?: { actor: string; owner: string },
) {
  if (!state || state.length > 1024) return;
  try {
    const attempt = z
      .object({
        owner: z.string(),
        actor: z.string(),
        returnTo: z.string(),
        agentId: z.string().uuid().optional(),
        findingId: z.string().uuid().optional(),
        restart: githubRestartPage.optional(),
        fixes: githubFixesPage.optional(),
      })
      .parse(JSON.parse(unseal(state, provider + "-return")));
    if (
      workspace &&
      (workspace.actor !== attempt.actor || workspace.owner !== attempt.owner)
    )
      return;
    return attempt;
  } catch {
    // Use the default page when the state has no return address.
  }
}

// A callback returns from the provider without the original query. Read the
// same sealed state as the provider handler, then check the current grant
// again before the handler is allowed to exchange a code or store anything.
export function integrationRequest(
  request: Request,
  cookie: (name: string) => string | undefined,
  actor?: string,
) {
  const url = new URL(request.url);
  const route = url.pathname.match(
    /^\/api\/integrations\/(github|linear|notifications\/(slack|discord))\/(setup|callback)$/,
  );
  if (!route) return request;
  const provider = route[1];
  if (actor && (provider === "github" || provider === "linear")) {
    const target = connectionReturn(provider, url.searchParams.get("state"));
    if (target) {
      const headers = new Headers(request.headers);
      headers.set(
        "x-lux-workspace",
        target.actor === actor ? target.owner : actor,
      );
      return new Request(url, { headers });
    }
  }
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

export function connectionDestination(
  destination: URL,
  slug: string,
  attempt?: ReturnType<typeof connectionReturn>,
) {
  if (destination.searchParams.get("github") === "restart") {
    if (attempt?.agentId) destination.hash = "agent/" + attempt.agentId;
    else if (attempt?.restart) {
      const page = attempt.restart;
      destination.searchParams.set("restartFrom", page.kind);
      destination.hash =
        page.kind === "agents" ? "agents" : page.kind + "/" + page.id;
    }
  }
  if (
    ["restart", "failed", "cancelled"].includes(
      destination.searchParams.get("linear") ?? "",
    ) &&
    attempt?.findingId
  )
    destination.hash = "finding/" + attempt.findingId;
  const section = destination.hash.slice(1);
  if (["reviews", "checks", "agents", "findings"].includes(section)) {
    destination.pathname = "/" + slug + "/" + section;
    destination.hash = "";
  } else destination.pathname = "/" + slug + "/agents";
  return destination;
}
