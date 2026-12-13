import * as z from "zod";
import { HTTP_METHODS } from "./scope-rules.ts";

export { HTTP_METHODS, defaultScope, isDefaultScope } from "./scope-rules.ts";

export const ruleSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(1000)
    .refine(
      (p) =>
        p.startsWith("/") &&
        !/[?#\\%]/.test(p) &&
        !p.includes("..") &&
        !p.slice(0, -1).includes("*") &&
        p
          .split("/")
          .every(
            (part) =>
              !/[{}]/.test(part) || /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(part),
          ),
      "Use /path or /path/* without a query string.",
    ),
  methods: z.array(z.enum(HTTP_METHODS)).min(1).max(7),
  purpose: z.enum(["test", "support"]).default("test"),
  effect: z.enum(["session", "resource"]).default("resource"),
});
export function usesLogin(task: string): boolean {
  return /\{\{login:(username|password|totp)\}\}/.test(task);
}

export function loginScopeError(agent: {
  task: string;
  mode: string;
  rules: z.infer<typeof ruleSchema>[];
}): string | undefined {
  if (
    agent.mode !== "vanilla" &&
    usesLogin(agent.task) &&
    !agent.rules.some((rule) => rule.methods.includes("POST"))
  )
    return "Allow a POST path for login.";
}
