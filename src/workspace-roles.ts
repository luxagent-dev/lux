import { scopes } from "./customer-permissions.ts";

export const workspaceRoles = [
  "admin",
  "operator",
  "viewer",
  "billing",
] as const;
export const workspaceRoleLabels = {
  admin: "Administrator",
  operator: "Operator",
  viewer: "Viewer",
  billing: "Billing",
} as const;
export type WorkspaceRole = (typeof workspaceRoles)[number];
export const rolePermissions: Record<WorkspaceRole, readonly string[]> = {
  admin: scopes.filter((scope) => scope !== "observe"),
  operator: ["read", "write", "run", "cleanup"],
  viewer: ["read"],
  billing: ["billing"],
};
