import { requiredScope } from "./customer-access.ts";

export function normalizeApiPath(path: string) {
  return path.endsWith("//") ? path : path.replace(/\/$/, "");
}

// Listing workspaces and reading or accepting an invitation act for the
// signed-in person, whichever workspace they have open. Everything else acts
// in the open workspace and is checked against the person's role there.
export function actsForPerson(path: string) {
  return /^\/api(?:\/v1)?\/(?:workspaces$|workspace\/profile$|findings\/team\/invites\/accept$|workspace\/invitations\/(?:accept|preview)$)/.test(
    normalizeApiPath(path),
  );
}
export function workspacePermission(
  method: string,
  rawPath: string,
  role?: string,
): string {
  const path = normalizeApiPath(rawPath).replace(/^\/api(?:\/v1)?(?=\/|$)/, "");
  if (
    path.startsWith("/workspace/billing") ||
    path.startsWith("/workspace/usage") ||
    (path === "/account" && method === "PUT")
  )
    return "billing";
  if (
    path === "/operator/workspace-billing" ||
    path === "/operator/workspace-allowance"
  )
    return "observe";
  if (
    path.startsWith("/workspace/audit") ||
    path.startsWith("/workspace/data/deletions")
  )
    return "admin";
  if (path === "/workspaces" && method === "GET" && role === "billing")
    return "billing";
  if (/^\/workspace\/service-accounts\/[^/]+\/tokens$/.test(path))
    return "admin";
  if (path === "/state" && role === "billing") return "billing";
  if (path === "/account" && method === "GET")
    return role === "billing" ? "billing" : "read";
  if (/^\/account\/(?:billing|costs?(?:\/|$)|cost-alert)/.test(path))
    return "billing";
  if (/^\/(?:tokens|connections|approvals)(?:\/|$)/.test(path)) return "admin";
  if (/^\/workspace(?:\/|$)/.test(path) && method !== "GET") return "admin";
  if (
    /^\/account(?:$|\/launch-defaults|\/evidence-retention)/.test(path) &&
    method !== "GET"
  )
    return "admin";
  // Showing a run to Lux support is an administrator's decision.
  if (/^\/runs\/[^/]+\/support-access$/.test(path) && method !== "GET")
    return "admin";
  if (/^\/account\/(?:provider-key|openai-key|webhook)/.test(path))
    return "credentials";
  if (/^\/integrations\/.*\/(?:start|callback|setup)$/.test(path))
    return "credentials";
  return requiredScope(method, path);
}
