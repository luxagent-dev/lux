export const permissionLabels = {
  read: "Read records and evidence",
  write: "Create and edit projects and agents",
  run: "Start and control runs",
  review: "Review and merge GitHub pull requests",
  credentials: "Manage credentials and repository access",
  cleanup:
    "Clean up tests, delete projects and agents, and set evidence retention",
} as const;
export const scopes = [
  "read",
  "write",
  "run",
  "credentials",
  "review",
  "cleanup",
] as const;
