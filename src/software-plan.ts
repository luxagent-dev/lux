import { z } from "zod";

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
    packages: z.array(z.object({ name: packageName, version }).strict()).max(3),
    setup: z.array(invocation).max(4),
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
      .min(1)
      .max(8),
    credentials: z
      .array(
        z
          .object({
            label: z.string().trim().min(1).max(100),
            variable: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
          })
          .strict(),
      )
      .max(3),
  })
  .strict()
  .refine(
    (plan) => plan.packages.length > 0,
    "Install at least one pinned package.",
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

export function softwareSecretName(variable: string) {
  return `LUX_TARGET_SOFTWARE_${variable}`;
}

export function allowedSoftwareCommand(
  plan: SoftwarePlan,
  program: string,
  args: string[],
) {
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
  const command = plan.commands.find(
    (item) =>
      item.program === program &&
      item.prefix.every((part, index) => args[index] === part),
  );
  return command
    ? `command://${program}/${command.prefix.map(encodeURIComponent).join("/")}`
    : "";
}
