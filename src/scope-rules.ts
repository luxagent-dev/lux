// Scope rules without their schema, so the browser can read them without
// loading zod on the first workspace load.
export const HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

export type ScopeRule = {
  path: string;
  methods: (typeof HTTP_METHODS)[number][];
  purpose: "test" | "support";
  effect: "session" | "resource";
};
export function defaultScope(): ScopeRule[] {
  return [
    {
      path: "/*",
      methods: [...HTTP_METHODS],
      purpose: "test",
      effect: "resource",
    },
  ];
}
export function isDefaultScope(rules: ScopeRule[]): boolean {
  const rule = rules[0];
  return (
    rules.length === 1 &&
    rule?.path === "/*" &&
    rule.purpose === "test" &&
    rule.effect === "resource" &&
    HTTP_METHODS.every((method) => rule.methods.includes(method))
  );
}
