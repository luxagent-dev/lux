import * as z from "zod";

const id = z.coerce.number().int().positive().safe();
export const deploymentEnvironments = ["production", "preview"] as const;
export type DeploymentEnvironment = (typeof deploymentEnvironments)[number];
export const deploymentRuleSchema = z
  .object({
    installationId: id,
    repositoryId: id,
    repositoryName: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    agentId: z.string().uuid(),
    environment: z
      .enum(deploymentEnvironments)
      .default("production")
      .describe(
        "production (default) runs the agent on its saved project after each production deployment. preview runs it on each pull request's preview deployment, tests what the pull request changes, and keeps one results comment on the pull request. Preview runs get no saved logins, API tokens, files, or MCP connections. Each repository can have one rule per environment.",
      ),
    enabled: z.boolean().default(true),
    maxRunsPerDay: z.number().int().min(1).max(20).default(1),
  })
  .strict();

export const previewChecksQuerySchema = z
  .object({ limit: z.coerce.number().int().min(1).max(50).default(20) })
  .strict();
