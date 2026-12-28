export const DEFAULT_TEST = {
  task: "Find a bug that matters to customers. Start with the most-used flows.",
  maxMinutes: 120,
  maxCostCents: 250,
  maxFindings: 10,
} as const;

// The task for a repository when nobody wrote one.
export const INVESTIGATION_TASK =
  "Find bugs in this codebase that are worth fixing. Start with the code that matters most.";
