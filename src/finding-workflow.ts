import * as z from "zod";

// Workflow definitions stay free of server dependencies so every client can
// validate and display the same states.
export const workflowStateSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  name: z.string().trim().min(1).max(60),
  category: z.enum(["open", "done", "canceled"]),
});
export const workflowSchema = z
  .object({ states: z.array(workflowStateSchema).min(2).max(12) })
  .strict()
  .refine(
    ({ states }) =>
      new Set(states.map((state) => state.key)).size === states.length &&
      new Set(states.map((state) => state.name.trim().toLowerCase())).size ===
        states.length &&
      states.some((state) => state.category === "open") &&
      states.some((state) => state.category !== "open"),
    "Use unique state keys, with at least one open state and one closed state.",
  );
export const defaultWorkflow = [
  { key: "triage", name: "Triage", category: "open" as const },
  { key: "planned", name: "Planned", category: "open" as const },
  { key: "in_progress", name: "In progress", category: "open" as const },
  { key: "fixed", name: "Fixed", category: "done" as const },
  { key: "invalid", name: "Invalid", category: "canceled" as const },
  { key: "duplicate", name: "Duplicate", category: "canceled" as const },
];
