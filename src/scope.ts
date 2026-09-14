import type { z } from "zod";
import type { ruleSchema } from "./domain.ts";

export const HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;
export function defaultScope(): z.infer<typeof ruleSchema>[] {
  return [
    {
      path: "/*",
      methods: [...HTTP_METHODS],
      purpose: "test",
      effect: "resource",
    },
  ];
}
export function isDefaultScope(rules: z.infer<typeof ruleSchema>[]): boolean {
  const rule = rules[0];
  return (
    rules.length === 1 &&
    rule?.path === "/*" &&
    rule.purpose === "test" &&
    rule.effect === "resource" &&
    HTTP_METHODS.every((method) => rule.methods.includes(method))
  );
}
