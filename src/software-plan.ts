import * as z from "zod";
import { CLI_IDS, CLI_BIN, type CliId } from "./cli-catalog.ts";

const argument = z
  .string()
  .min(1)
  .max(500)
  // oxlint-disable-next-line no-control-regex -- Reject control characters in untrusted paths or commands.
  .refine((value) => !/[\u0000-\u001f]/.test(value));
const program = z.string().regex(/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/);
const packageName = z
  .string()
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
const version = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
const invocation = z
  .object({ program, args: z.array(argument).max(16) })
  .strict();

export const softwarePlanSchema = z
  .object({
    clis: z
      .array(z.enum(CLI_IDS))
      .max(3)
      .refine(
        (ids) => new Set(ids).size === ids.length,
        "Select each CLI once.",
      )
      .optional(),
    packages: z
      .array(z.object({ name: packageName, version }).strict())
      .max(3)
      .default([]),
    setup: z.array(invocation).max(4).default([]),
    commands: z
      .array(
        z
          .object({
            program,
            prefix: z.array(argument).min(1).max(8),
            purpose: z.string().trim().min(1).max(200),
          })
          .strict(),
      )
      .max(8)
      .default([]),
    credentials: z
      .array(
        z
          .object({
            label: z.string().trim().min(1).max(100),
            variable: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
          })
          .strict(),
      )
      .max(3)
      .default([]),
  })
  .strict()
  .refine(
    (plan) =>
      (plan.packages.length > 0 && plan.commands.length > 0) ||
      Boolean(plan.clis?.length),
    "Select a supported CLI or a pinned package with approved commands.",
  )
  .refine(
    (plan) =>
      new Set(plan.packages.map((item) => item.name)).size ===
      plan.packages.length,
    "List each package once.",
  )
  .refine(
    (plan) =>
      new Set(plan.credentials.map((item) => item.variable)).size ===
      plan.credentials.length,
    "List each credential once.",
  );

export type SoftwarePlan = z.infer<typeof softwarePlanSchema>;

export { softwareSecretName } from "./software-secret.ts";

export function allowedSoftwareCommand(
  plan: SoftwarePlan,
  program: string,
  args: string[],
) {
  if (selectedCli(plan, program)) return true;
  return plan.commands.some(
    (command) =>
      command.program === program &&
      command.prefix.every((part, index) => args[index] === part),
  );
}

export function softwareSurface(
  plan: SoftwarePlan,
  program: string,
  args: string[],
) {
  const selected = selectedCli(plan, program);
  if (selected) return `command://${selected}/`;
  const command = plan.commands.find(
    (item) =>
      item.program === program &&
      item.prefix.every((part, index) => args[index] === part),
  );
  return command
    ? `command://${program}/${command.prefix.map(encodeURIComponent).join("/")}`
    : "";
}

function selectedCli(plan: SoftwarePlan, program: string) {
  return plan.clis
    ?.map((id) => id.split("@")[0]!)
    .find((name) => program === name || program === `${CLI_BIN}/${name}`);
}

// Catalog binaries have fixed sources and hashes. Custom installation, setup,
// command plans and legacy credential injection still need workspace approval.
export function isCatalogPlan(plan: SoftwarePlan | undefined) {
  return Boolean(
    plan?.clis?.length &&
    !plan.packages.length &&
    !plan.setup.length &&
    !plan.commands.length &&
    !plan.credentials.length,
  );
}

export function selectClis(plan: SoftwarePlan | undefined, ids: CliId[]) {
  const next: SoftwarePlan = {
    packages: [],
    setup: [],
    commands: [],
    credentials: [],
    ...plan,
  };
  delete next.clis;
  if (ids.length) return softwarePlanSchema.parse({ ...next, clis: ids });
  return next.packages.length ||
    next.setup.length ||
    next.commands.length ||
    next.credentials.length
    ? softwarePlanSchema.parse(next)
    : undefined;
}
export function softwareSurfaces(plan: SoftwarePlan) {
  return [
    ...new Set([
      ...plan.commands.map((command) =>
        softwareSurface(plan, command.program, command.prefix),
      ),
      ...(plan.clis || []).map((id) =>
        softwareSurface(plan, id.split("@")[0]!, []),
      ),
    ]),
  ];
}
