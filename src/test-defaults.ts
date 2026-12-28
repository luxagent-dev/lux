export const DEFAULT_TEST = {
  task: "Find a bug that matters to customers. Start with the most-used flows.",
  maxMinutes: 120,
  maxCostCents: 250,
  maxFindings: 10,
} as const;

// The task for a repository. Lux decides where to look, so nobody has to write one.
export const INVESTIGATION_TASK =
  "Find bugs in this codebase that are worth fixing. Decide for yourself where to look.";

// The name of an agent that was saved without one.
export const DEFAULT_AGENT_NAME = "Find any bug";
