import { ensure } from "./domain.ts";
import type { WorkerHost, WorkerMachine } from "./worker-host.ts";
import { WORKER_GUEST } from "./worker-size.ts";
export type FlyMachine = WorkerMachine;
export class Fly implements WorkerHost {
  async request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    ensure(
      process.env.FLY_APP &&
        /^[a-z0-9-]+$/.test(process.env.FLY_APP) &&
        process.env.FLY_API_TOKEN,
      "Fly is not configured.",
      503,
    );
    const response = await fetch(
      `https://api.machines.dev/v1/apps/${process.env.FLY_APP}/machines${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${process.env.FLY_API_TOKEN}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      },
    );
    if (response.status === 404 && method === "GET") return null as T;
    ensure(response.ok, `Fly request failed (${response.status}).`, 502);
    if (response.status === 204) return null as T;
    return (await response.json()) as T;
  }
  list() {
    return this.request<FlyMachine[]>("");
  }
  get(id: string) {
    return this.request<FlyMachine | null>(`/${encodeURIComponent(id)}`);
  }
  async create(
    runId: string,
    attempt: string,
    token: string,
    expiresAt: number,
  ) {
    ensure(
      process.env.FLY_IMAGE?.includes("@sha256:"),
      "FLY_IMAGE must use an immutable image digest.",
      503,
    );
    ensure(
      process.env.APP_ORIGIN?.startsWith("https://"),
      "APP_ORIGIN must use HTTPS.",
      503,
    );
    const name = `lux-${runId}`;
    const body = {
      name,
      region: process.env.FLY_REGION || "iad",
      config: {
        image: process.env.FLY_IMAGE,
        guest: WORKER_GUEST,
        env: {
          APP_ORIGIN: process.env.APP_ORIGIN,
          LUX_RUN_ID: runId,
          LUX_RUN_TOKEN: token,
          LUX_EXPIRES_AT: String(expiresAt),
        },
        metadata: { lux_run: runId, lux_attempt: attempt },
        restart: { policy: "no" },
        auto_destroy: false,
        services: [],
      },
    };
    // The name is unique in Fly, so one retry cannot create a second machine.
    for (let attemptNo = 0; attemptNo < 2; attemptNo++) {
      try {
        return await this.request<FlyMachine>("", "POST", body);
      } catch (error) {
        const existing = (await this.list().catch(() => [])).find(
          (machine) =>
            machine.name === name &&
            machine.config.metadata?.lux_run === runId &&
            machine.config.metadata.lux_attempt === attempt,
        );
        if (existing) return existing;
        if (attemptNo) throw error;
      }
    }
    throw new Error("Worker creation requires reconciliation.");
  }
  async destroy(machine: FlyMachine, runId: string, attempt: string) {
    ensure(
      machine.config.metadata?.lux_run === runId &&
        machine.config.metadata.lux_attempt === attempt,
      "Machine ownership does not match.",
      409,
    );
    if (machine.state !== "destroyed")
      await this.request(`/${machine.id}?force=true`, "DELETE");
    const remaining = await this.get(machine.id);
    ensure(
      remaining === null ||
        (remaining.state === "destroyed" &&
          remaining.config.metadata?.lux_run === runId &&
          remaining.config.metadata.lux_attempt === attempt),
      "Machine deletion is not yet confirmed.",
      502,
    );
  }
}
