import { Fly } from "./fly.ts";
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
  ): Promise<WorkerMachine>;
  destroy(
    machine: WorkerMachine,
    runId: string,
    attempt: string,
  ): Promise<void>;
}
export async function workerHost(): Promise<WorkerHost> {
  if (localRuntime()) {
    const { Podman } = await import("./podman.ts");
    return new Podman();
  }
  return new Fly();
}
