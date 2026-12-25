import { UserError } from "./domain.ts";
import { localRuntime } from "./runtime.ts";

export interface WorkerMachine {
  id: string;
  name: string;
  state: string;
  config: { metadata?: Record<string, string> };
  events?: {
    type: string;
    request?: {
      exit_event?: {
        exit_code?: number;
        signal?: number;
        guest_signal?: number;
      };
    };
  }[];
}
export interface WorkerHost {
  list(): Promise<WorkerMachine[]>;
  get(id: string): Promise<WorkerMachine | null>;
  create(
    runId: string,
    attempt: string,
    token: string,
    expiresAt: number,
    approvedOrigins?: readonly string[],
  ): Promise<WorkerMachine>;
  destroy(
    machine: WorkerMachine,
    runId: string,
    attempt: string,
  ): Promise<void>;
}
// Hosted Lux runs in provider sandboxes and private connectors. It owns no
// worker compute, so it has no machines to inspect or remove.
export const noHostedWorkers: WorkerHost = {
  list: async () => [],
  get: async () => null,
  create: async () => {
    throw new UserError(
      "Hosted Lux has no worker compute. Use a provider-hosted run or a private connector.",
      409,
    );
  },
  destroy: async () => {},
};
export async function workerHost(): Promise<WorkerHost> {
  if (localRuntime()) {
    const { Podman } = await import("./podman.ts");
    return new Podman();
  }
  return noHostedWorkers;
}
