import * as z from "zod";
import { httpUrl } from "./http-url.ts";
import { MODEL_IDS, currentModel, PROVIDERS, modelProvider } from "./models.ts";
import { EXECUTION_IDS } from "./execution.ts";
import { workspaceRoles, policyCapabilityRoles } from "./workspace-roles.ts";
const unique = <T>(items: T[]) => new Set(items).size === items.length;
const roles = z
  .array(z.enum(workspaceRoles))
  .max(workspaceRoles.length)
  .refine(unique, "Use each role once.");
const capabilityRoles = (key: keyof typeof policyCapabilityRoles) =>
  roles.refine(
    (values) =>
      values.every((role) =>
        policyCapabilityRoles[key].some((allowed) => allowed === role),
      ),
    "Choose a role that already has this permission.",
  );
export const workspacePolicyInput = z
  .object({
    providers: z
      .array(
        z.enum(
          Object.keys(PROVIDERS) as [
            keyof typeof PROVIDERS,
            ...(keyof typeof PROVIDERS)[],
          ],
        ),
      )
      .min(1)
      .max(Object.keys(PROVIDERS).length)
      .refine(unique)
      .nullable()
      .default(null),
    models: z
      .preprocess(
        (values) => {
          if (
            !Array.isArray(values) ||
            values.length > MODEL_IDS.length + 1 ||
            !unique(values)
          )
            return values;
          return [...new Set(values.map(currentModel))];
        },
        z.array(z.enum(MODEL_IDS)).min(1).max(MODEL_IDS.length).refine(unique),
      )
      .nullable()
      .default(null),
    executions: z
      .array(z.enum(EXECUTION_IDS))
      .min(1)
      .max(EXECUTION_IDS.length)
      .refine(unique)
      .nullable()
      .default(null),
    origins: z
      .array(
        httpUrl
          .refine((value) => {
            const u = new URL(value);
            return u.pathname === "/" && !u.search && !u.hash;
          }, "Use an origin without a path, query, or fragment.")
          .transform((value) => new URL(value).origin),
      )
      .min(1)
      .max(100)
      .refine(unique)
      .nullable()
      .default(null),
    credentialRoles: capabilityRoles("credentialRoles").default(["admin"]),
    exportRoles: capabilityRoles("exportRoles").default([
      "admin",
      "operator",
      "viewer",
    ]),
    spendingRoles: capabilityRoles("spendingRoles").default([
      "admin",
      "operator",
      "billing",
    ]),
  })
  .strict()
  .refine(
    (value) =>
      !value.providers ||
      !value.models ||
      value.models.some((model) =>
        value.providers!.includes(modelProvider(model)),
      ),
    "Allow at least one model from an approved provider.",
  );
export type WorkspacePolicy = z.infer<typeof workspacePolicyInput>;
export const defaultWorkspacePolicy = workspacePolicyInput.parse({});

export function allowedWorkspaceModels(
  policy: Pick<WorkspacePolicy, "models" | "providers">,
) {
  return MODEL_IDS.filter(
    (model) =>
      (!policy.models || policy.models.includes(model)) &&
      (!policy.providers || policy.providers.includes(modelProvider(model))),
  );
}

export const workspacePolicyUpdateInput = workspacePolicyInput.safeExtend({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type WorkspacePolicyView = WorkspacePolicy & { revision: string };
