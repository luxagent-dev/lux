import { removePublisherSettings } from "./publisher-environment.ts";
import { MAX_WORKER_MINUTES } from "./run-limits.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ensure } from "./domain.ts";
import { localRuntime, localControlOrigin } from "./runtime.ts";
import type { WorkerHost, WorkerMachine } from "./worker-host.ts";

const exec = promisify(execFile);
export async function podman(
  args: string[],
  environment: Record<string, string | undefined> = {},
  timeout = 30000,
) {
  ensure(localRuntime(), "Podman is available only in local mode.", 503);
  const connection = process.env.LUX_PODMAN_CONNECTION;
  try {
    return (
      await exec(
        "podman",
        [...(connection ? ["--connection", connection] : []), ...args],
        {
          env: removePublisherSettings({ ...process.env, ...environment }),
          timeout,
          maxBuffer: 4 * 1024 * 1024,
        },
      )
    ).stdout.trim();
  } catch {
    // Commands can contain credentials in their environment. Never return CLI errors.
    throw new Error(
      `Local container operation failed: ${args[0]}. Check Podman and local service status.`,
    );
  }
}
// A connector on the same machine as its server reaches it at a loopback
// address. Workers run in containers, where loopback is the container itself,
// so they reach the machine through Podman's host name instead.
export function connectorOriginForWorkers(origin: string) {
  const url = new URL(origin);
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    url.hostname = "host.containers.internal";
  return url.origin;
}
export function localInstance() {
  ensure(localRuntime(), "Local runtime is required.", 503);
  const instance = process.env.LUX_LOCAL_INSTANCE;
  ensure(
    instance && /^lux-local-[a-f0-9]{16}$/.test(instance),
    "Invalid local instance.",
    503,
  );
  return instance;
}
export class Podman implements WorkerHost {
  private connector?: { origin: string };
  constructor(connector?: { origin: string }) {
    this.connector = connector;
  }
  async list(): Promise<WorkerMachine[]> {
    return this.inspectMatches();
  }
  private async inspectMatches(id?: string): Promise<WorkerMachine[]> {
    const ids = await podman([
      "ps",
      "-aq",
      "--filter",
      `label=lux_instance=${localInstance()}`,
      "--filter",
      "label=lux_role=worker",
      ...(id ? ["--filter", `id=${id}`] : []),
    ]);
    if (!ids) return [];
    const rows = JSON.parse(await podman(["inspect", ...ids.split(/\s+/)])) as {
      Id: string;
      Name: string;
      State: { Status: string };
      Config: { Labels: Record<string, string> };
    }[];
    return rows.map((row) => ({
      id: row.Id,
      name: row.Name,
      state:
        row.State.Status === "running"
          ? "started"
          : row.State.Status === "created"
            ? "created"
            : "stopped",
      config: {
        metadata: {
          lux_run: row.Config.Labels.lux_run!,
          lux_attempt: row.Config.Labels.lux_attempt!,
        },
      },
    }));
  }
  async get(id: string) {
    ensure(/^[a-f0-9]{12,64}$/.test(id), "Invalid container ID.", 400);
    return (
      (await this.inspectMatches(id)).find((machine) =>
        machine.id.startsWith(id),
      ) || null
    );
  }
  async create(
    runId: string,
    attempt: string,
    token: string,
    expiresAt: number,
    approvedOrigins?: readonly string[],
  ) {
    ensure(
      [runId, attempt].every((id) => /^[a-f0-9-]{36}$/.test(id)),
      "Invalid worker identity.",
    );
    const seconds = Math.ceil((expiresAt - Date.now()) / 1000);
    ensure(
      seconds > 0 && seconds <= MAX_WORKER_MINUTES * 60,
      "Invalid worker expiry.",
    );
    const image = process.env.LUX_WORKER_IMAGE;
    ensure(
      image && /^(sha256:)?[a-f0-9]{64}$/.test(image),
      "Local worker image must use an immutable image ID.",
      503,
    );
    const profile = process.env.LUX_WORKER_SECCOMP;
    ensure(
      profile?.startsWith("/") && !profile.includes("\n"),
      "Local Chromium security profile is missing.",
      503,
    );
    const origin = this.connector
      ? connectorOriginForWorkers(this.connector.origin)
      : localControlOrigin(process.env.LUX_WORKER_ORIGIN || "", true);
    ensure(
      !this.connector || approvedOrigins?.length,
      "Private worker target approval is missing.",
    );
    const instance = localInstance();
    const environment = {
      APP_ORIGIN: origin,
      LUX_RUN_ID: runId,
      LUX_RUN_TOKEN: token,
      LUX_EXPIRES_AT: String(expiresAt),
      LUX_RUNTIME: "local",
      ...(this.connector
        ? { LUX_CONNECTOR_TARGET_ORIGINS: JSON.stringify(approvedOrigins) }
        : {}),
    };
    // No database, model, storage, host directories, or container socket enter the worker.
    const id = await podman(
      [
        "run",
        "-d",
        "--pull=never",
        "--name",
        `${instance}-${runId}`,
        "--label",
        `lux_instance=${instance}`,
        "--label",
        "lux_role=worker",
        "--label",
        `lux_run=${runId}`,
        "--label",
        `lux_attempt=${attempt}`,
        "--network",
        // Native Linux must reach services bound only to the host loopback.
        process.platform === "linux"
          ? "pasta:--map-gw,-a,10.0.2.100,-n,24,-g,10.0.2.2"
          : `${instance}-workers`,
        ...(process.platform === "linux"
          ? ["--add-host", "host.containers.internal:10.0.2.2"]
          : []),
        "--restart=no",
        "--timeout",
        String(seconds),
        "--stop-timeout",
        "10",
        "--cpus",
        "2",
        "--memory",
        "4g",
        "--pids-limit",
        "512",
        "--security-opt",
        "no-new-privileges",
        "--security-opt",
        `seccomp=${profile}`,
        "--shm-size",
        "256m",
        "--log-opt",
        "max-size=10mb",
        ...Object.keys(environment).flatMap((name) => ["--env", name]),
        image,
      ],
      environment,
    );
    const machine = await this.get(id);
    ensure(machine, "Worker creation requires reconciliation.", 502);
    return machine;
  }
  async destroy(machine: WorkerMachine, runId: string, attempt: string) {
    const current = await this.get(machine.id);
    if (!current) return;
    ensure(
      current.config.metadata?.lux_run === runId &&
        current.config.metadata.lux_attempt === attempt,
      "Machine ownership does not match.",
      409,
    );
    await podman(["rm", "-f", current.id]);
    ensure(
      (await this.get(current.id)) === null,
      "Worker deletion is not yet confirmed.",
      502,
    );
  }
}
