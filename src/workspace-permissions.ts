import { requiredScope } from "./customer-access.ts";
import { customerOperation } from "./customer-operations.ts";
export function workspacePermission(
  method: string,
  rawPath: string,
  role?: string,
): string {
  const path = rawPath
    .replace(/^\/api(?:\/v1)?(?=\/|$)/, "")
    .replace(/\/$/, "");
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
  if (/^\/account\/(?:provider-key|openai-key|webhook)/.test(path))
    return "credentials";
  if (/^\/integrations\/.*\/(?:start|callback|setup)$/.test(path))
    return "credentials";
  // In a company workspace, a change that is not a published operation needs
  // an administrator, so new routes are never open to other roles by default.
  if (role && method !== "GET" && !customerOperation(method, path))
    return "admin";
  return requiredScope(method, path);
}
