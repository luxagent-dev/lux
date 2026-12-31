import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as z from "zod";
import chromiumProfile from "../infra/chromium-seccomp.json" with { type: "json" };
import { connectorCycle, type ConnectorState } from "./connector-client.ts";
import { UserError } from "./domain.ts";
import { httpUrl } from "./http-url.ts";
import { Podman, podman } from "./podman.ts";
import {
  enginesInVirtualMachine,
  installSeccompVolume,
} from "./podman-engine-files.ts";

// A private connector runs test workers on a machine inside the customer's
// network. It polls the Lux server outbound for work and starts each worker
// with Podman, so targets only that network can reach become testable.

export const connectorHelp = `Usage: lux connector init|run|rotate|upgrade|recover --config <file>

Run tests against sites on a private network. Create the connector in your
company workspace's settings first; it shows a token once.

init     Save the connector's settings. Set LUX_CONNECTOR_TOKEN, then pass
         --origin <Lux server address>, --image <worker image>, and
         --allow-origin <site> for each site it may test. Build or pull the
         worker image with Podman first. The Chromium security profile is
         installed unless you pass --seccomp <path>.
run      Poll for work. --once does one pass and stops.
rotate   Save a new token after rotating it in workspace settings. Set
         LUX_CONNECTOR_TOKEN.
upgrade  Use a new worker image. Stop runs, build or pull the image, pin it in
         workspace settings, then pass --image.
recover  Stop one attempt left on this machine: --run-id <id> --attempt-id
         <id>. Stop the other connector process first.

Keep the config file private: it holds the connector's token.`;

const configInput = z
  .object({
    origin: httpUrl.refine((value) => {
      const url = new URL(value);
      return (
        url.origin === value &&
        (url.protocol === "https:" ||
          ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      );
    }, "Use the server's https:// address, or a loopback address on this machine."),
    token: z.string().min(40).max(100),
    image: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    seccomp: z.string().startsWith("/"),
    origins: z.array(httpUrl).min(1).max(100),
    installationId: z.uuid(),
  })
  .strict();
type ConnectorConfig = z.infer<typeof configInput>;

const tokenInput = z
  .string({ error: "Set LUX_CONNECTOR_TOKEN to the connector's token." })
  .min(40)
  .max(100);

// The local name for this installation's containers, network and volumes.
const instanceFor = (installationId: string) =>
  `lux-local-${installationId.replaceAll("-", "").slice(0, 16)}`;

function useLocalPodman(config?: ConnectorConfig) {
  Object.assign(process.env, {
    LUX_RUNTIME: "local",
    ...(config
      ? {
          LUX_LOCAL_INSTANCE: instanceFor(config.installationId),
          LUX_WORKER_IMAGE: config.image,
          LUX_WORKER_SECCOMP: config.seccomp,
        }
      : {}),
  });
}

// An image ID as given, or the ID of an image already pulled under that name.
async function imageId(reference: string | undefined) {
  if (!reference) throw new UserError("Pass --image with the worker image.");
  if (/^sha256:[a-f0-9]{64}$/.test(reference)) return reference;
  useLocalPodman();
  const id = await podman([
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    reference,
  ]).catch(() => {
    throw new UserError(
      `Build or pull ${reference} with Podman first. The connector never pulls images.`,
    );
  });
  return `sha256:${id.replace(/^sha256:/, "")}`;
}

// Installs the security profile Lux ships for workers and returns its path
// as the Podman engine sees it.
async function installProfile(
  configPath: string,
  installationId: string,
  image: string,
) {
  const content = `${JSON.stringify(chromiumProfile, null, 2)}\n`;
  if (!enginesInVirtualMachine()) {
    const path = join(dirname(configPath), "chromium-seccomp.json");
    await writeFile(path, content, { mode: 0o644 });
    return path;
  }
  useLocalPodman();
  const directory = await mkdtemp(join(tmpdir(), "lux-connector-"));
  try {
    const source = join(directory, "chromium-seccomp.json");
    await writeFile(source, content);
    return await installSeccompVolume(
      instanceFor(installationId),
      source,
      image,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function persist(file: string, value: unknown) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.json`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  await rename(temporary, file);
}

async function readConfig(path: string) {
  if ((await stat(path)).mode & 0o077)
    throw new UserError(
      "The connector config must be readable only by its owner (chmod 600).",
    );
  return configInput.parse(JSON.parse(await readFile(path, "utf8")));
}

export async function connectorCommand(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      config: { type: "string" },
      origin: { type: "string" },
      image: { type: "string" },
      seccomp: { type: "string" },
      "allow-origin": { type: "string", multiple: true },
      once: { type: "boolean" },
      "run-id": { type: "string" },
      "attempt-id": { type: "string" },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(connectorHelp);
    return 0;
  }
  if (!values.config)
    throw new UserError(
      "Pass --config with a private file to keep settings in.",
    );
  const path = resolve(values.config);

  if (command === "init") {
    const installationId = randomUUID();
    const image = await imageId(values.image);
    const draft = configInput.parse({
      origin: values.origin,
      token: tokenInput.parse(process.env.LUX_CONNECTOR_TOKEN),
      image,
      seccomp: values.seccomp || "/pending",
      origins: values["allow-origin"],
      installationId,
    });
    // Refuse to replace another installation before installing anything.
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const file = await open(path, "wx", 0o600);
    try {
      const config = {
        ...draft,
        seccomp:
          values.seccomp || (await installProfile(path, installationId, image)),
      };
      await file.writeFile(JSON.stringify(config, null, 2) + "\n");
    } catch (error) {
      await file.close();
      await rm(path, { force: true });
      throw error;
    }
    await file.close();
    console.log(
      "Connector settings saved. From the Lux checkout, use the same config file to start the connector.",
    );
    console.log("bun run lux connector run --config <file>");
    return 0;
  }

  const config = await readConfig(path);
  if (command === "rotate") {
    config.token = tokenInput.parse(process.env.LUX_CONNECTOR_TOKEN);
    await persist(path, config);
    console.log("Connector token replaced.");
    return 0;
  }
  if (command === "upgrade") {
    config.image = await imageId(values.image);
    useLocalPodman();
    await podman(["image", "inspect", config.image]);
    await persist(path, config);
    console.log(
      "Connector image updated. Pin the same image in workspace settings before starting new runs.",
    );
    return 0;
  }
  if (command !== "run" && command !== "recover")
    throw new UserError("Use init, run, rotate, upgrade or recover.");
  return reconcile(path, config, command === "recover", values);
}

async function reconcile(
  path: string,
  config: ConnectorConfig,
  recovering: boolean,
  values: { once?: boolean; "run-id"?: string; "attempt-id"?: string },
) {
  useLocalPodman(config);
  const statePath = `${path}.state.json`;
  const stateInput = z
    .object({
      installationId: z.literal(config.installationId),
      attempts: z
        .array(
          z
            .object({
              runId: z.uuid(),
              attemptId: z.uuid(),
              expiresAt: z.number(),
            })
            .strict(),
        )
        .max(20),
    })
    .strict();
  let state: ConnectorState;
  try {
    state = stateInput.parse(JSON.parse(await readFile(statePath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    state = { installationId: config.installationId, attempts: [] };
    await persist(statePath, state);
  }
  if (recovering) {
    const runId = z.uuid().parse(values["run-id"]),
      attemptId = z.uuid().parse(values["attempt-id"]);
    const existing = state.attempts.find(
      (item) => item.attemptId === attemptId,
    );
    if (existing && existing.runId !== runId)
      throw new UserError("This attempt belongs to another run.");
    if (existing) existing.expiresAt = Date.now();
    else state.attempts.push({ runId, attemptId, expiresAt: Date.now() });
    await persist(statePath, state);
  }
  // Podman keeps workers independently bounded with --timeout, even if the
  // server or this process disappears. Never start a VM or pull an image.
  await podman(["image", "inspect", config.image]);
  if (!enginesInVirtualMachine()) await stat(config.seccomp);
  if (enginesInVirtualMachine()) {
    const network = `${process.env.LUX_LOCAL_INSTANCE}-workers`;
    await podman(["network", "inspect", network]).catch(() =>
      podman(["network", "create", network]),
    );
  }
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  const client = {
    ...config,
    cleanupOnly: recovering,
    state,
    leaseId: randomUUID(),
    host: new Podman({ origin: config.origin }),
    save: () => persist(statePath, state),
  };
  let failures = 0,
    recoveryPasses = 0,
    exitCode = 0;
  while (!stop.signal.aborted) {
    try {
      const status = await connectorCycle(client);
      failures = 0;
      console.log(
        JSON.stringify({
          healthy: status.healthy,
          revoked: status.revoked,
          assignments: status.assignments.length,
        }),
      );
      if (
        values.once ||
        (recovering && ++recoveryPasses >= 2) ||
        (status.revoked && !status.assignments.length)
      )
        break;
      if (recovering) continue;
      await delay(status.assignments.length ? 10000 : 60000, undefined, {
        signal: stop.signal,
      }).catch(() => {});
    } catch (error) {
      if (stop.signal.aborted) break;
      console.error(
        error instanceof Error
          ? error.message
          : "Connector reconciliation failed.",
      );
      if (
        values.once ||
        recovering ||
        (error instanceof UserError && [401, 403].includes(error.status))
      ) {
        exitCode = 1;
        break;
      }
      failures++;
      await delay(
        Math.min(60000, 1000 * 2 ** Math.min(failures, 6)),
        undefined,
        {
          signal: stop.signal,
        },
      ).catch(() => {});
    }
  }
  return exitCode;
}
