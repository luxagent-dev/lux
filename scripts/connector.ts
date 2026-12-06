import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import {
  readFile,
  writeFile,
  rename,
  mkdir,
  open,
  stat,
} from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as z from "zod";
import { httpUrl } from "../src/http-url.ts";
import { connectorCycle } from "../src/connector-client.ts";
import type { ConnectorState } from "../src/connector-client.ts";
import { Podman, podman } from "../src/podman.ts";
import { UserError } from "../src/domain.ts";
const { values, positionals } = parseArgs({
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
if (values.help) {
  console.log(
    "Usage: node scripts/connector.ts init|run|rotate|upgrade|recover --config /private/path/connector.json\nInit: set LUX_CONNECTOR_TOKEN; supply --origin https://lux.example --image sha256:... --seccomp /absolute/chromium.json --allow-origin https://private.example (repeatable). Pull the approved worker image before running.\nRun: polls outbound; --once performs one bounded reconciliation.\nRotate: set LUX_CONNECTOR_TOKEN after rotating in workspace settings. Preserve the installation ID.\nUpgrade: stop runs and finish cleanup, update the pinned image in workspace settings, pull it with Podman, and run upgrade --image sha256:... with the same config file. No image is pulled automatically.\nRecover: stop the other connector process, then use recover --run-id UUID --attempt-id UUID with the original installation config. It stops that attempt and reports absence only after inspecting this host. It never accepts new work.",
  );
} else {
  const path = resolve(values.config || "");
  if (!values.config)
    throw new Error("Supply --config with a private persistent file path.");
  const configInput = z
    .object({
      origin: httpUrl.refine((value) => {
        const url = new URL(value);
        return (
          url.origin === value &&
          (url.protocol === "https:" ||
            ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
        );
      }),
      token: z.string().min(40).max(100),
      image: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      seccomp: z.string().startsWith("/"),
      origins: z.array(httpUrl).min(1).max(100),
      installationId: z.uuid(),
    })
    .strict();
  const persist = async (file: string, value: unknown) => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.json`;
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, file);
  };
  if (positionals[0] === "init") {
    const config = configInput.parse({
      origin: values.origin,
      token: process.env.LUX_CONNECTOR_TOKEN,
      image: values.image,
      seccomp: values.seccomp,
      origins: values["allow-origin"],
      installationId: randomUUID(),
    });
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(config, null, 2) + "\n");
    } finally {
      await file.close();
    }
    console.log("Connector configuration saved. Start it with run.");
  } else {
    if ((await stat(path)).mode & 0o077)
      throw new Error(
        "Connector config must be readable only by its owner (chmod 600).",
      );
    const config = configInput.parse(JSON.parse(await readFile(path, "utf8")));
    if (positionals[0] === "rotate") {
      config.token = z
        .string()
        .min(40)
        .max(100)
        .parse(process.env.LUX_CONNECTOR_TOKEN);
      await persist(path, config);
      console.log("Connector identity replaced.");
    } else if (positionals[0] === "upgrade") {
      const image = configInput.shape.image.parse(values.image);
      Object.assign(process.env, { LUX_RUNTIME: "local" });
      await podman(["image", "inspect", image]);
      config.image = image;
      await persist(path, config);
      console.log(
        "Connector image updated. Pin the same image in workspace settings before starting new runs.",
      );
    } else {
      const recovering = positionals[0] === "recover";
      if (positionals[0] !== "run" && !recovering)
        throw new Error("Choose init, run, rotate, or upgrade.");
      Object.assign(process.env, {
        LUX_RUNTIME: "local",
        LUX_LOCAL_INSTANCE: `lux-local-${config.installationId.replaceAll("-", "").slice(0, 16)}`,
        LUX_WORKER_IMAGE: config.image,
        LUX_WORKER_SECCOMP: config.seccomp,
      });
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
          throw new Error("This attempt belongs to another run.");
        if (existing) existing.expiresAt = Date.now();
        else state.attempts.push({ runId, attemptId, expiresAt: Date.now() });
        await persist(statePath, state);
      }
      // Podman keeps workers independently bounded with --timeout, even if control
      // or this process disappears. Never start a VM or pull an image implicitly.
      await podman(["image", "inspect", config.image]);
      await stat(config.seccomp);
      if (process.platform !== "linux") {
        try {
          await podman([
            "network",
            "inspect",
            `${process.env.LUX_LOCAL_INSTANCE}-workers`,
          ]);
        } catch {
          await podman([
            "network",
            "create",
            `${process.env.LUX_LOCAL_INSTANCE}-workers`,
          ]);
        }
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
        recoveryPasses = 0;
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
          });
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
            process.exitCode = 1;
            break;
          }
          failures++;
          await delay(
            Math.min(60000, 1000 * 2 ** Math.min(failures, 6)),
            undefined,
            { signal: stop.signal },
          ).catch(() => {});
        }
      }
    }
  }
}
