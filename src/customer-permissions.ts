export const permissionLabels = {
  read: "Read records and evidence",
  write: "Create and edit projects and agents",
  run: "Start and control runs",
  credentials: "Manage target and OpenAI credentials",
  cleanup: "Clean up tests and delete projects and agents",
} as const;
export const scopes = [
  "read",
  "write",
  "run",
  "credentials",
  "cleanup",
] as const;
