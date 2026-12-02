import { localRuntime } from "./runtime.ts";
import { ensure } from "./domain.ts";
import { EXECUTION_IDS, EXECUTIONS, type Execution } from "./execution.ts";

export function executionCheck(execution: Execution = "openai_hosted") {
  const available =
    execution === "openai_hosted" ||
    (localRuntime() &&
      /^lux-local-[a-f0-9]{16}$/.test(process.env.LUX_LOCAL_INSTANCE || "") &&
      /^(sha256:)?[a-f0-9]{64}$/.test(process.env.LUX_WORKER_IMAGE || "") &&
      /^http:\/\/host\.containers\.internal:\d+$/.test(
        process.env.LUX_WORKER_ORIGIN || "",
      ) &&
      Boolean(process.env.LUX_WORKER_SECCOMP?.startsWith("/")));
  return {
    label: "Execution",
    status: available ? ("pass" as const) : ("fail" as const),
    detail: available
      ? EXECUTIONS[execution]
      : localRuntime()
        ? "Start local Lux with Podman to use a local worker. No hosted fallback will be started."
        : "Local workers are unavailable on hosted Lux. Choose Hosted sandbox.",
  };
}

export function availableExecutions(): Execution[] {
  return EXECUTION_IDS.filter(
    (execution) => executionCheck(execution).status === "pass",
  );
}

export function requireAvailableExecution(execution?: Execution) {
  const check = executionCheck(execution);
  ensure(check.status === "pass", check.detail, 409);
}
