export const permissionLabels = {
  admin: "Manage workspace members and security",
  billing: "Manage workspace billing and usage",
  observe: "Read platform logs (operators only)",
  read: "Read records and evidence",
  write: "Create and edit projects and agents",
  run: "Start and control runs",
  review: "Review and merge GitHub pull requests",
  credentials: "Manage credentials and repository access",
  cleanup:
    "Clean up tests, delete projects and agents, and set evidence retention",
} as const;
export const scopes = [
  "admin",
  "billing",
  "observe",
  "read",
  "write",
  "run",
  "credentials",
  "review",
  "cleanup",
] as const;

// Named bundles of scopes for people choosing token access. Tokens still store
// and send plain scopes; a level is only a label for a known scope set.
export type AccessLevel = {
  id: "read" | "run" | "full";
  label: string;
  description: string;
  scopes: string[];
};

const levelDefinitions = [
  {
    id: "read",
    label: "Read only",
    description: "See projects, runs, findings, and evidence.",
    scopes: ["read"],
  },
  {
    id: "run",
    label: "Run tests",
    description: "Also create projects and agents, and start runs.",
    scopes: ["read", "write", "run"],
  },
  {
    id: "full",
    label: "Full access",
    description: "Every permission this token can have.",
    scopes: undefined,
  },
] as const;

const sameScopes = (a: readonly string[], b: readonly string[]) =>
  new Set(a).size === new Set(b).size && a.every((scope) => b.includes(scope));

// Levels that fit the scopes a token may hold, without duplicates. Operator
// log access is never part of a level; it must be chosen on purpose.
export function accessLevels(available: readonly string[]): AccessLevel[] {
  const grantable = available.filter((scope) => scope !== "observe");
  const levels: AccessLevel[] = [];
  for (const level of levelDefinitions) {
    const levelScopes = level.scopes ? [...level.scopes] : grantable;
    if (
      !levelScopes.length ||
      !levelScopes.every((scope) => grantable.includes(scope)) ||
      levels.some((other) => sameScopes(other.scopes, levelScopes))
    )
      continue;
    levels.push({ ...level, scopes: levelScopes });
  }
  return levels;
}

// The level whose scopes exactly match a token, or undefined for custom access.
export function accessLevelFor(
  tokenScopes: readonly string[],
  available: readonly string[],
): AccessLevel | undefined {
  return accessLevels(available).find((level) =>
    sameScopes(level.scopes, tokenScopes),
  );
}

// A CTE that records when the credential row in `credential` was last used.
// Every request still checks the credential, but its row is written at most
// once a minute, so polling does not turn each read into a write.
export const recordCredentialUse = (
  table: "lux_customer_tokens" | "lux_agent_connections",
) => `used AS (UPDATE ${table} t SET last_used_at=now() FROM credential c
  WHERE t.id=c.id AND (c.last_used_at IS NULL OR c.last_used_at<now()-interval '1 minute'))`;
