import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, open, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { createServer } from "node:net";
import { Pool } from "pg";
import { checkedSourceSha } from "./checked-source.mjs";
import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketEncryptionCommand,
} from "@aws-sdk/client-s3";
import { podman, Podman } from "../src/podman.ts";
import { localControlOrigin } from "../src/runtime.ts";
import { provisionRuntimeRole } from "../src/database-permissions.ts";
import { withDatabaseClient } from "../src/database-client.ts";

const root = resolve(import.meta.dirname, "..");
const directory = resolve(root, ".lux-local");
const instance = `lux-local-${createHash("sha256").update(root).digest("hex").slice(0, 16)}`;
const workerPlatform =
  process.env.LUX_WORKER_PLATFORM ||
  `linux/${process.arch === "arm64" ? "arm64" : "amd64"}`;
const validationSuites: Record<string, { suite: string; worker: boolean }> = {
  test: { suite: "all", worker: true },
  "test-core": { suite: "core", worker: true },
  "test-runtime": { suite: "runtime", worker: true },
  "test-hosted": { suite: "hosted", worker: false },
  "test-worker": { suite: "worker", worker: true },
  "test-services": { suite: "services", worker: true },
  "test-unit": { suite: "unit", worker: false },
  "test-browser": { suite: "browser", worker: false },
};
const configPath = resolve(directory, "config.json");
// Release tags are resolved to local immutable image IDs before each worker starts.
const postgresImage = "docker.io/library/postgres:17.6-bookworm";
const storageImage =
  "ghcr.io/coollabsio/minio@sha256:a4938f37f1be1841b8e7b627ad0207b265345fd0d063e42d7410c78af0e63e68"; // RELEASE.2025-04-22T22-12-26Z
interface Config {
  instance: string;
  appPort: number;
  databasePort: number;
  storagePort: number;
  password: string;
  encryptionKey: string;
  csrf: string;
  cron: string;
  storageKey: string;
}
export async function freePort() {
  const server = createServer();
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No local port is available.");
  await new Promise<void>((done) => server.close(() => done()));
  return address.port;
}
export async function config(): Promise<Config> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    const saved = JSON.parse(await readFile(configPath, "utf8")) as Config;
    if (
      saved.instance !== instance ||
      ![saved.appPort, saved.databasePort, saved.storagePort].every(
        (p) => Number.isInteger(p) && p > 1024 && p < 65536,
      ) ||
      ![
        saved.password,
        saved.encryptionKey,
        saved.csrf,
        saved.cron,
        saved.storageKey,
      ].every((s) => typeof s === "string" && s.length >= 32)
    )
      throw new Error(
        "Invalid local configuration. Restore its backup; do not replace encryption keys.",
      );
    return saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const volumes = JSON.parse(
    await podman(["volume", "ls", "--format", "json"]),
  ) as { Name: string }[];
  if (
    volumes.some((volume) =>
      [`${instance}-database`, `${instance}-evidence`].includes(volume.Name),
    )
  )
    throw new Error(
      "Local data exists but its encryption configuration is missing. Restore .lux-local/config.json from backup.",
    );
  const saved: Config = {
    instance,
    appPort: 3100,
    databasePort: await freePort(),
    storagePort: await freePort(),
    password: randomBytes(32).toString("hex"),
    encryptionKey: randomBytes(32).toString("base64"),
    csrf: randomBytes(32).toString("hex"),
    cron: randomBytes(32).toString("hex"),
    storageKey: randomBytes(32).toString("base64"),
  };
  await writeFile(configPath, JSON.stringify(saved, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return saved;
}
export function localEnvironment(
  saved: Config,
  clerk: Record<string, string | undefined> = {},
) {
  if (process.env.VERCEL)
    throw new Error("Local services cannot run on Vercel.");
  const runtimePassword = createHash("sha256")
    .update(`lux-runtime:${saved.password}`)
    .digest("hex");
  const runtimeUrl = `postgresql://lux_runtime:${runtimePassword}@127.0.0.1:${saved.databasePort}/lux_local`;
  return {
    ...process.env,
    ...clerk,
    // These values override any production .env file that Next.js loads.
    LUX_RUNTIME: "local",
    LUX_LOCAL_INSTANCE: saved.instance,
    APP_ORIGIN: `http://localhost:${saved.appPort}`,
    LUX_WORKER_ORIGIN: `http://host.containers.internal:${saved.appPort}`,
    DATABASE_URL: runtimeUrl,
    LUX_RUNTIME_DATABASE_URL: runtimeUrl,
    LUX_MIGRATION_DATABASE_URL: `postgresql://lux:${saved.password}@127.0.0.1:${saved.databasePort}/lux_local`,
    LUX_TEST_DATABASE_URL: `postgresql://lux:${saved.password}@127.0.0.1:${saved.databasePort}/lux_test_local`,
    LUX_ENCRYPTION_KEY: saved.encryptionKey,
    LUX_CSRF_SECRET: saved.csrf,
    CRON_SECRET: saved.cron,
    AWS_REGION: "us-east-1",
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${saved.storagePort}`,
    AWS_ACCESS_KEY_ID: "luxlocal",
    AWS_SECRET_ACCESS_KEY: saved.password,
    AWS_SESSION_TOKEN: "",
    AWS_PROFILE: "",
    AWS_ENDPOINT_URL: "",
    AWS_EC2_METADATA_DISABLED: "true",
    S3_BUCKET: "lux-evidence",
    FLY_APP: "",
    FLY_API_TOKEN: "",
    FLY_IMAGE: "",
    LUX_BILLING_MODE: clerk.LUX_BILLING_MODE || "",
    OPENAI_API_KEY:
      clerk.LUX_BILLING_MODE === "prepaid" ? clerk.OPENAI_API_KEY || "" : "",
    LUX_HOSTED_ANTHROPIC_API_KEY:
      clerk.LUX_BILLING_MODE === "prepaid"
        ? clerk.LUX_HOSTED_ANTHROPIC_API_KEY || ""
        : "",
    LUX_HOSTED_DAILY_LIMIT_CENTS: clerk.LUX_HOSTED_DAILY_LIMIT_CENTS || "",
    METRONOME_API_TOKEN:
      clerk.LUX_BILLING_MODE === "prepaid"
        ? clerk.METRONOME_API_TOKEN || ""
        : "",
    STRIPE_SECRET_KEY:
      clerk.LUX_BILLING_MODE === "prepaid" ? clerk.STRIPE_SECRET_KEY || "" : "",
    LUX_METRONOME_RATE_CARD_ID: clerk.LUX_METRONOME_RATE_CARD_ID || "",
    LUX_METRONOME_CREDIT_PRODUCT_ID:
      clerk.LUX_METRONOME_CREDIT_PRODUCT_ID || "",
    LUX_METRONOME_DELIVERY_METHOD_ID:
      clerk.LUX_METRONOME_DELIVERY_METHOD_ID || "",
    LUX_STRIPE_CREDIT_PRODUCT_ID: clerk.LUX_STRIPE_CREDIT_PRODUCT_ID || "",
    STRIPE_WEBHOOK_SECRET: clerk.STRIPE_WEBHOOK_SECRET || "",
    LUX_RUN_ID: "",
    LUX_RUN_TOKEN: "",
    LUX_MAX_MACHINES: "2",
    LUX_MONTHLY_MINUTES: "300",
  };
}
async function clerkEnvironment() {
  let values: Record<string, string | undefined>;
  try {
    values = parseEnv(await readFile(resolve(root, ".env.local"), "utf8"));
  } catch {
    throw new Error(
      "Create .env.local with Clerk development keys. Run bun run local:help for the required settings.",
    );
  }
  if (
    !values.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.startsWith("pk_test_") ||
    !values.CLERK_SECRET_KEY?.startsWith("sk_test_") ||
    !values.CLERK_WEBHOOK_SIGNING_SECRET?.startsWith("whsec_")
  )
    throw new Error(
      "Local sign-in requires Clerk development keys and a webhook signing secret in .env.local. Production keys are not accepted.",
    );
  return Object.fromEntries(
    [
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      "CLERK_SECRET_KEY",
      "CLERK_WEBHOOK_SIGNING_SECRET",
      "CLERK_JWT_KEY",
      "LUX_CLERK_RELAY_TOKEN",
      "LUX_BILLING_MODE",
      "OPENAI_API_KEY",
      "LUX_HOSTED_ANTHROPIC_API_KEY",
      "LUX_HOSTED_DAILY_LIMIT_CENTS",
      "METRONOME_API_TOKEN",
      "STRIPE_SECRET_KEY",
      "LUX_METRONOME_RATE_CARD_ID",
      "LUX_METRONOME_CREDIT_PRODUCT_ID",
      "LUX_METRONOME_DELIVERY_METHOD_ID",
      "LUX_STRIPE_CREDIT_PRODUCT_ID",
      "STRIPE_WEBHOOK_SECRET",
    ].map((key) => [key, values[key] || ""]),
  );
}
async function webhookRelay() {
  const token = process.env.LUX_CLERK_RELAY_TOKEN;
  if (!token) return undefined; // An external forwarder can deliver the same signed webhook.
  if (!/^c_[A-Za-z0-9]{10}$/.test(token))
    throw new Error("Invalid Clerk development relay token.");
  const child = spawn(
    "clerk",
    [
      "webhooks",
      "listen",
      "--token",
      token,
      "--forward-to",
      `${process.env.APP_ORIGIN}/api/clerk-webhook`,
      "--json",
    ],
    { stdio: ["ignore", "pipe", "ignore"], detached: true },
  );
  try {
    await new Promise<void>((done, fail) => {
      const timeout = setTimeout(
        () => fail(new Error("Clerk webhook relay did not start.")),
        15000,
      );
      let buffer = "";
      const onData = (data: Buffer) => {
        buffer += data.toString();
        if (buffer.length > 8192) {
          clearTimeout(timeout);
          fail(new Error("Invalid Clerk relay response."));
          return;
        }
        if (!buffer.includes("\n")) return;
        try {
          const ready = JSON.parse(buffer.split("\n")[0]!);
          if (
            ready.type !== "ready" ||
            ready.relay_url !== `https://webhooks.clerk.com/in/${token}/`
          )
            throw new Error("Unexpected Clerk relay address.");
          clearTimeout(timeout);
          child.stdout.off("data", onData);
          child.stdout.resume();
          done();
        } catch (error) {
          clearTimeout(timeout);
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      };
      child.stdout.on("data", onData);
      child.once("error", (error) => {
        clearTimeout(timeout);
        fail(error);
      });
      child.once("exit", () => {
        clearTimeout(timeout);
        fail(new Error("Clerk webhook relay stopped."));
      });
    });
    console.log("Clerk development webhook relay is ready.");
    return child;
  } catch (error) {
    stopRelay(child);
    throw error;
  }
}
export function stopRelay(child?: ReturnType<typeof spawn>) {
  if (!child?.pid) return;
  try {
    // The Clerk launcher spawns a native child. Stop both in their own process group.
    process.kill(-child.pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH")
      console.error("Clerk relay could not be stopped.");
  }
}
async function command(args: string[], env = process.env) {
  await new Promise<void>((done, fail) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env,
      stdio: "inherit",
    });
    child.once("error", fail);
    child.once("exit", (code) =>
      code === 0 ? done() : fail(new Error(`Local command failed (${code}).`)),
    );
  });
}
async function ownedContainers() {
  const ids = await podman([
    "ps",
    "-aq",
    "--filter",
    `label=lux_instance=${instance}`,
  ]);
  return ids ? ids.split(/\s+/) : [];
}
async function installSeccomp() {
  const profile = resolve(root, "infra/chromium-seccomp.json");
  if (process.platform !== "darwin") {
    process.env.LUX_WORKER_SECCOMP = profile;
    return;
  }
  const volumeName = `${instance}-security`;
  const [volume] = JSON.parse(
    await podman(["volume", "inspect", volumeName]),
  ) as { Mountpoint: string; Labels?: Record<string, string> }[];
  if (
    !volume ||
    volume.Labels?.lux_instance !== instance ||
    !volume.Mountpoint.startsWith("/")
  )
    throw new Error("Local security volume ownership does not match.");
  const installer = `${instance}-security-install-${randomBytes(4).toString("hex")}`;
  await podman([
    "create",
    "--name",
    installer,
    "--label",
    `lux_instance=${instance}`,
    "--label",
    "lux_role=security-install",
    "--volume",
    `${volumeName}:/profile`,
    postgresImage,
    "true",
  ]);
  try {
    // Podman copies into the mounted volume on the engine host, including Lima.
    // The worker receives the same source profile through its absolute host path.
    await podman([
      "cp",
      profile,
      `${installer}:/profile/chromium-seccomp.json`,
    ]);
  } finally {
    await podman(["rm", "--force", installer]);
  }
  process.env.LUX_WORKER_SECCOMP = `${volume.Mountpoint}/chromium-seccomp.json`;
}
// Both startup branches must settle before main() can stop local containers.
export async function serviceReadiness(
  database: () => Promise<void>,
  evidence: () => Promise<void>,
) {
  const results = await Promise.allSettled([
    Promise.resolve().then(database),
    Promise.resolve().then(evidence),
  ]);
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
}
export async function services(saved: Config) {
  await podman(["info"]);
  // Persistent volumes keep records and encrypted evidence across stop/start.
  for (const role of [
    "database",
    "evidence",
    ...(process.platform === "darwin" ? ["security"] : []),
  ]) {
    const name = `${instance}-${role}`;
    const existing = JSON.parse(
      await podman(["volume", "ls", "--format", "json"]),
    ) as { Name: string; Labels?: Record<string, string> }[];
    const volume = existing.find((v) => v.Name === name);
    if (volume && volume.Labels?.lux_instance !== instance)
      throw new Error("Local volume ownership does not match.");
    if (!volume)
      await podman([
        "volume",
        "create",
        "--label",
        `lux_instance=${instance}`,
        name,
      ]);
  }
  await installSeccomp();
  if (process.platform !== "linux") {
    const networks = JSON.parse(
      await podman(["network", "ls", "--format", "json"]),
    ) as { name: string; labels?: Record<string, string> }[];
    const network = networks.find((n) => n.name === `${instance}-workers`);
    if (network && network.labels?.lux_instance !== instance)
      throw new Error("Local network ownership does not match.");
    if (!network)
      await podman([
        "network",
        "create",
        "--label",
        `lux_instance=${instance}`,
        `${instance}-workers`,
      ]);
  }
  const start = async (
    role: string,
    args: string[],
    env: Record<string, string | undefined>,
  ) => {
    const name = `${instance}-${role}`;
    const rows = JSON.parse(await podman(["ps", "-a", "--format", "json"])) as {
      Names: string[];
      Labels: Record<string, string>;
      Id: string;
      State: string;
    }[];
    const row = rows.find((r) => r.Names.includes(name));
    if (row) {
      if (row.Labels.lux_instance !== instance || row.Labels.lux_role !== role)
        throw new Error("Local container ownership does not match.");
      if (row.State !== "running") await podman(["start", row.Id]);
    } else
      await podman(
        [
          "run",
          "-d",
          "--name",
          name,
          "--label",
          `lux_instance=${instance}`,
          "--label",
          `lux_role=${role}`,
          "--restart=no",
          "--cpus",
          "1",
          "--memory",
          "768m",
          "--pids-limit",
          "256",
          "--log-opt",
          "max-size=10mb",
          ...args,
        ],
        env,
        180000,
      );
  };
  await serviceReadiness(
    async () => {
      await start(
        "database",
        [
          "-p",
          `127.0.0.1:${saved.databasePort}:5432`,
          "-v",
          `${instance}-database:/var/lib/postgresql/data`,
          "-e",
          "POSTGRES_USER",
          "-e",
          "POSTGRES_PASSWORD",
          "-e",
          "POSTGRES_DB",
          postgresImage,
        ],
        {
          POSTGRES_USER: "lux",
          POSTGRES_PASSWORD: saved.password,
          POSTGRES_DB: "lux_local",
        },
      );
      const pool = new Pool({
        connectionString: process.env.LUX_MIGRATION_DATABASE_URL,
        connectionTimeoutMillis: 1000,
      });
      try {
        await until(
          async () => {
            await pool.query("SELECT 1");
            return true;
          },
          60000,
          "PostgreSQL did not start.",
        );
        if (
          !(
            await pool.query(
              "SELECT 1 FROM pg_database WHERE datname='lux_test_local'",
            )
          ).rowCount
        )
          await pool.query("CREATE DATABASE lux_test_local");
      } finally {
        await pool.end();
      }
    },
    async () => {
      await start(
        "evidence",
        [
          "-p",
          `127.0.0.1:${saved.storagePort}:9000`,
          "-v",
          `${instance}-evidence:/data`,
          "-e",
          "MINIO_ROOT_USER",
          "-e",
          "MINIO_ROOT_PASSWORD",
          "-e",
          "MINIO_KMS_SECRET_KEY",
          storageImage,
          "server",
          "/data",
          "--console-address",
          ":9001",
        ],
        {
          MINIO_ROOT_USER: "luxlocal",
          MINIO_ROOT_PASSWORD: saved.password,
          MINIO_KMS_SECRET_KEY: `lux-local:${saved.storageKey}`,
        },
      );
      const s3 = new S3Client({
        region: "us-east-1",
        endpoint: process.env.AWS_ENDPOINT_URL_S3,
        forcePathStyle: true,
        credentials: {
          accessKeyId: "luxlocal",
          secretAccessKey: saved.password,
        },
        maxAttempts: 1,
      });
      try {
        await until(
          async () =>
            (
              await fetch(
                `${process.env.AWS_ENDPOINT_URL_S3}/minio/health/ready`,
                {
                  signal: AbortSignal.timeout(1000),
                },
              )
            ).ok,
          60000,
          "Evidence storage did not start.",
        );
        // Readiness can precede authenticated bucket access during startup.
        await until(
          async () => {
            try {
              await s3.send(new HeadBucketCommand({ Bucket: "lux-evidence" }));
            } catch (error) {
              if (
                (error as { $metadata?: { httpStatusCode?: number } }).$metadata
                  ?.httpStatusCode !== 404
              )
                throw error;
              await s3.send(
                new CreateBucketCommand({ Bucket: "lux-evidence" }),
              );
            }
            await s3.send(
              new PutBucketEncryptionCommand({
                Bucket: "lux-evidence",
                ServerSideEncryptionConfiguration: {
                  Rules: [
                    {
                      ApplyServerSideEncryptionByDefault: {
                        SSEAlgorithm: "AES256",
                      },
                    },
                  ],
                },
              }),
            );
            return true;
          },
          60000,
          "Evidence bucket setup did not finish.",
        );
        // MinIO does not support the multipart-abort rule in infra/s3.yaml.
      } catch (error) {
        console.error("Evidence storage setup failed.", {
          code: error instanceof Error ? error.name : "Unknown",
          status: (error as { $metadata?: { httpStatusCode?: number } })
            .$metadata?.httpStatusCode,
        });
        throw error;
      } finally {
        s3.destroy();
      }
    },
  );
  await command(["scripts/migrate.ts"]);
  const permissions = new Pool({
    connectionString: process.env.LUX_MIGRATION_DATABASE_URL,
    max: 1,
  });
  try {
    const url = new URL(process.env.LUX_RUNTIME_DATABASE_URL!);
    await withDatabaseClient(permissions, (client) =>
      provisionRuntimeRole(client, {
        name: url.username,
        password: url.password,
      }),
    );
  } finally {
    await permissions.end();
  }
}
export async function until(
  check: () => Promise<boolean>,
  milliseconds: number,
  message: string,
  signal?: AbortSignal,
) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    signal?.throwIfAborted();
    try {
      if (await check()) return;
    } catch {
      // Not ready yet; poll again.
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(message);
}
export async function buildWorker(timeout = 600000) {
  console.log("Build the production worker image.");
  await podman(
    [
      "build",
      "--platform",
      workerPlatform,
      "-f",
      "Dockerfile.worker",
      "-t",
      `${instance}-worker`,
      root,
    ],
    {},
    timeout,
  );
  process.env.LUX_WORKER_IMAGE = await podman([
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    `${instance}-worker`,
  ]);
}
export async function stop() {
  const ids = await ownedContainers();
  if (ids.length) await podman(["stop", "--time", "10", ...ids], {}, 60000);
  const workers = new Podman();
  for (const machine of await workers.list())
    await workers.destroy(
      machine,
      machine.config.metadata!.lux_run!,
      machine.config.metadata!.lux_attempt!,
    );
  console.log(
    "Local containers stopped. Database, evidence, and encryption keys are retained.",
  );
}
export async function main(action = process.argv[2] || "up") {
  if (action === "help") {
    console.log(`Local Lux uses the production Next.js app, PostgreSQL, encrypted S3 storage, and the production worker in Podman.

1. Install Node.js 24, Bun dependencies, and Podman. Start your Podman machine on macOS. On Linux, also install passt (the pasta network helper).
2. Create .env.local with these Clerk DEVELOPMENT settings:
   NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_...
   CLERK_SECRET_KEY=sk_test_...
   CLERK_WEBHOOK_SIGNING_SECRET=whsec_...
   LUX_CLERK_RELAY_TOKEN=c_... (optional managed relay)
3. Run bun run start:local. Open http://localhost:3100 and sign in.
4. Save your own OpenAI key in account settings. Real agent runs incur model costs.

Use a Clerk development instance configured for localhost. For a managed relay, install the Clerk CLI and run clerk webhooks token once. Save that token as LUX_CLERK_RELAY_TOKEN in .env.local. Add https://webhooks.clerk.com/in/TOKEN/ as a development webhook endpoint for user.deleted, then save its signing secret. start:local starts and stops the relay with the app. You can also use your own webhook forwarder.
Set LUX_PODMAN_CONNECTION to select an existing Podman connection.
For a target on this computer, use its normal localhost URL and allow local network access in its project. The worker maps loopback URLs to this computer.
Ctrl-C stops this app and its containers. bun run local:stop also stops containers after an interrupted session.
Records and keys stay in .lux-local/config.json and the named Podman volumes. Back up all three together. Old SQLite files stay untouched.
bun run test:local runs the offline local infrastructure checks. It does not need Clerk or OpenAI keys.
The local scheduler runs only while start:local runs. Workers have independent hard time limits.`);
    return;
  }
  const validation = Object.hasOwn(validationSuites, action)
    ? validationSuites[action]
    : undefined;
  if (!["up", "stop", "status", "preflight"].includes(action) && !validation)
    throw new Error("Unknown local command. Run bun run local:help.");
  if (process.env.VERCEL)
    throw new Error("Local services cannot run on Vercel.");
  process.env.LUX_RUNTIME = "local";
  process.env.LUX_LOCAL_INSTANCE = instance;
  const saved = await config();
  const clerk = action === "up" ? await clerkEnvironment() : {};
  Object.assign(process.env, localEnvironment(saved, clerk));
  localControlOrigin(process.env.APP_ORIGIN!);
  if (action === "status") {
    console.log(
      await podman([
        "ps",
        "-a",
        "--filter",
        `label=lux_instance=${instance}`,
        "--format",
        "{{.Names}} {{.Status}}",
      ]),
    );
    return;
  }
  // Hold one controller per worktree. A stale lock is removed only after its PID is absent.
  const lockPath = resolve(directory, "controller.lock");
  try {
    const pid = Number(await readFile(lockPath, "utf8"));
    if (!Number.isInteger(pid) || pid < 1)
      throw new Error("Invalid local controller lock.");
    try {
      process.kill(pid, 0);
      throw new Error(
        `Local controller ${pid} is active. Stop it with Ctrl-C first.`,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    await rm(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const lock = await open(lockPath, "wx", 0o600);
  await lock.writeFile(String(process.pid));
  let child: ReturnType<typeof spawn> | undefined;
  let relay: ReturnType<typeof spawn> | undefined;
  let stopping = false;
  const cancelled = new AbortController();
  const shutdown = () => {
    stopping = true;
    cancelled.abort(new Error("Local app stopped."));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    if (action === "stop") return;
    if (validation?.worker && process.env.LUX_CI_IMAGE_REGISTRY === "true")
      await serviceReadiness(
        () => services(saved),
        () => command(["scripts/ci-images.mjs", "prefetch-worker"]),
      );
    else await services(saved);
    if (stopping) return;
    const testing = Boolean(validation);
    if (action === "preflight" && process.env.LUX_TEST_PLAN)
      await command(["scripts/build-native-browser.mjs"], process.env);
    if (testing || action === "preflight") {
      await command(
        validation
          ? [
              "scripts/verify.mjs",
              validation.suite,
              ...(validation.worker ? ["--local-worker"] : []),
            ]
          : process.env.LUX_TEST_PLAN
            ? ["scripts/test-suite.mjs", "unit"]
            : ["--run", "test"],
        {
          ...process.env,
          LUX_RUNTIME: "hosted",
          LUX_CONTAINER_ENGINE: "podman",
          LUX_MONTHLY_MINUTES: "10000",
          LUX_WORKER_PLATFORM: workerPlatform,
          LUX_WORKER_IMAGE_TAG: `${instance}-worker`,
          CONTAINER_CONNECTION: process.env.LUX_PODMAN_CONNECTION,
          NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsubHV4LnRlc3Qk",
        },
      );
      if (action === "preflight" || (validation && !validation.worker)) return;
    }
    if (testing)
      process.env.LUX_WORKER_IMAGE = await podman([
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        `${instance}-worker`,
      ]);
    else await buildWorker();
    if (stopping) return;
    if (testing) {
      if (validation?.suite === "worker") return;
      // The isolated worker fixture ran as soon as its image was ready. These
      // checks restart shared services, so they must wait for the whole gate.
      await command(["test/local-persistence.ts"]);
      await command(["test/hosted-browser.ts"], {
        ...process.env,
        LUX_BROWSER_LOCAL: "1",
        LUX_MONTHLY_MINUTES: "10000",
      });
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/checked-worker.json",
        JSON.stringify({
          sha: checkedSourceSha(),
          image: process.env.LUX_WORKER_IMAGE,
        }),
      );
      return;
    }
    relay = await webhookRelay();
    relay?.once("exit", () => {
      if (!stopping) {
        process.exitCode = 1;
        console.error(
          "Clerk relay stopped. Local Lux will stop to keep account cleanup consistent.",
        );
      }
      shutdown();
    });
    console.log(
      `Local services are ready. Open ${process.env.APP_ORIGIN}. Stop with Ctrl-C.`,
    );
    child = spawn(
      process.execPath,
      [
        "scripts/build-web.mjs",
        "--watch",
        "--hostname",
        "localhost",
        "--port",
        String(saved.appPort),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --dns-result-order=ipv4first`,
        },
        stdio: "inherit",
      },
    );
    child.once("error", () => {
      process.exitCode = 1;
      shutdown();
    });
    child.once("exit", (code) => {
      if (!stopping) {
        process.exitCode = code || 1;
        console.error("The local app stopped unexpectedly.");
      }
      shutdown();
    });
    await until(
      async () => {
        if (stopping) throw new Error("Local app stopped.");
        return (
          (
            await fetch(`${process.env.APP_ORIGIN}/api/state`, {
              signal: AbortSignal.timeout(2000),
            })
          ).status === 401
        );
      },
      60000,
      "The local app did not start.",
      cancelled.signal,
    );
    while (!stopping) {
      try {
        const response = await fetch(`${process.env.APP_ORIGIN}/api/cron`, {
          headers: { authorization: `Bearer ${saved.cron}` },
          signal: AbortSignal.any([
            AbortSignal.timeout(55000),
            cancelled.signal,
          ]),
        });
        if (!response.ok)
          console.error(
            `Local scheduler failed (${response.status}). It will try again on the next tick.`,
          );
      } catch {
        if (!stopping)
          console.error("Local scheduler could not reach the app.");
      }
      // Never overlap dispatch requests; shutdown stays responsive.
      for (let second = 0; second < 60 && !stopping; second++)
        await new Promise((done) => setTimeout(done, 1000));
    }
  } finally {
    shutdown();
    if (action === "up" && child?.exitCode === null) {
      // Keep the API available while workers perform registered target cleanup.
      const pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        connectionTimeoutMillis: 2000,
      });
      try {
        await pool.query(
          "UPDATE lux_records SET data=data || '{\"state\":\"stopping\",\"stopReason\":\"Local app stopped\"}'::jsonb WHERE kind='run' AND data->>'state' NOT IN ('completed','stopped','failed')",
        );
        const { dispatch } = await import("../src/dispatch.ts");
        const deadline = Date.now() + 30000;
        do {
          await dispatch(undefined, undefined, false);
          const pending = await pool.query(
            "SELECT 1 FROM lux_jobs WHERE state NOT IN ('retired','blocked') LIMIT 1",
          );
          if (!pending.rowCount) break;
          await new Promise((done) => setTimeout(done, 1000));
        } while (Date.now() < deadline);
      } catch {
        console.error(
          "Some run cleanup remains unconfirmed. Review it after the next start.",
        );
      } finally {
        await pool.end();
        const { database } = await import("../src/postgres.ts");
        await database().end();
      }
    }
    child?.kill("SIGTERM");
    stopRelay(relay);
    // Leave interrupted jobs durable for the next start. Never claim target or provider cleanup.
    await stop().catch(() => {
      console.error(
        "Local container stop failed. Run bun run local:stop after Podman is available.",
      );
      process.exitCode = 1;
    });
    await lock.close();
    await rm(lockPath, { force: true });
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch((error) => {
    console.error(
      error instanceof Error ? error.message : "Local setup failed.",
    );
    process.exitCode = 1;
  });
