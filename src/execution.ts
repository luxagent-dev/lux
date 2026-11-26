export const EXECUTION_IDS = ["openai_hosted", "local_worker"] as const;
export type Execution = (typeof EXECUTION_IDS)[number];
export const EXECUTIONS = {
  openai_hosted: "OpenAI-hosted sandbox",
  local_worker: "Local worker",
} satisfies Record<Execution, string>;
