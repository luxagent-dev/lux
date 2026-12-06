import { database } from "./postgres.ts";
import { ensure } from "./domain.ts";
import type { WorkerHost, WorkerMachine } from "./worker-host.ts";
// Cloud control requests removal; only the outbound customer's next observation
// can confirm it. An offline connector never becomes a successful deletion.
export class ConnectorHost implements WorkerHost {
  private id: string;
  constructor(id: string) {
    this.id = id;
  }
  async list(): Promise<WorkerMachine[]> {
    const rows = (
      await database().query(
        "SELECT * FROM lux_jobs WHERE connector_id=$1 AND state<>'retired' AND machine_id IS NOT NULL AND connector_machine_state<>'destroyed'",
        [this.id],
      )
    ).rows;
    return rows.map((row) => ({
      id: row.machine_id,
      name: row.run_id,
      state: row.connector_machine_state || "created",
      config: {
        metadata: { lux_run: row.run_id, lux_attempt: row.attempt_id },
      },
    }));
  }
  async get(id: string) {
    return (await this.list()).find((machine) => machine.id === id) || null;
  }
  async create(): Promise<WorkerMachine> {
    throw new Error("Only the outbound connector can create private workers.");
  }
  async destroy(machine: WorkerMachine, runId: string, attempt: string) {
    const row = (
      await database().query(
        "UPDATE lux_jobs SET connector_remove=true WHERE connector_id=$1 AND run_id=$2 AND attempt_id=$3 AND machine_id=$4 RETURNING connector_machine_state",
        [this.id, runId, attempt, machine.id],
      )
    ).rows[0];
    ensure(
      row?.connector_machine_state === "destroyed",
      "Waiting for private connector to confirm worker removal.",
      409,
    );
  }
}
