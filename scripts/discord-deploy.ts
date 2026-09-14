import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeText } from "../src/discord-commands.ts";
import { discordConfig } from "../src/discord-bot.ts";

const config = discordConfig();
const app = process.env.FLY_APP;
if (!app || !process.env.FLY_API_TOKEN)
  throw new Error("Fly app and API token are required.");
const connection = process.env.DISCORD_PODMAN_CONNECTION;
const base = connection ? ["--connection", connection] : [];
function podman(args: string[], input?: string) {
  const r = spawnSync("podman", [...base, ...args], {
    input,
    encoding: "utf8",
    stdio: input ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
  });
  if (r.status !== 0)
    throw new Error(
      `Podman ${args[0]} failed. Check Podman and registry access.`,
    );
  return r.stdout.trim();
}
async function fly<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const r = await fetch(`https://api.machines.dev/v1/apps/${app}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${process.env.FLY_API_TOKEN}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok)
    throw new Error(
      `Fly ${method} ${path} failed (${r.status}): ${safeText(await r.text()).slice(0, 1000)}. Reconcile existing resources before retrying.`,
    );
  return (await r.json()) as T;
}
type Machine = {
  id: string;
  state: string;
  config: {
    metadata?: Record<string, string>;
    mounts?: { volume: string; path: string }[];
  };
};
type Volume = {
  id: string;
  name: string;
  region: string;
  attached_machine_id?: string;
};
const machines = await fly<Machine[]>("/machines");
const existing = machines.filter(
  (m) =>
    m.state !== "destroyed" && m.config.metadata?.lux_service === "discord",
);
if (existing.length > 1)
  throw new Error(
    "More than one Discord machine exists. Reconcile before deploying.",
  );
const volumes = (await fly<Volume[]>("/volumes")).filter(
  (v) => v.name === "lux_discord",
);
if (volumes.length > 1)
  throw new Error(
    "More than one Discord volume exists. Reconcile before deploying.",
  );
if (
  volumes[0]?.attached_machine_id &&
  volumes[0].attached_machine_id !== existing[0]?.id
)
  throw new Error("Discord volume is attached to another machine.");
const tag = `registry.fly.io/${app}:discord`;
podman(
  ["login", "registry.fly.io", "--username", "x", "--password-stdin"],
  process.env.FLY_API_TOKEN,
);
console.log("Building the Discord service with Podman.");
podman([
  "build",
  "--platform",
  "linux/amd64",
  "-f",
  "Dockerfile.discord",
  "-t",
  tag,
  ".",
]);
const directory = mkdtempSync(join(tmpdir(), "lux-discord-image-"));
let image: string;
try {
  const path = join(directory, "digest");
  podman(["push", "--digestfile", path, tag]);
  const digest = readFileSync(path, "utf8").trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(digest))
    throw new Error("Invalid pushed image digest.");
  image = `registry.fly.io/${app}@${digest}`;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
const volume =
  volumes[0] ||
  (await fly<Volume>("/volumes", "POST", {
    name: "lux_discord",
    region: process.env.FLY_REGION || "iad",
    size_gb: 1,
    encrypted: true,
    snapshot_retention: 1,
  }));
const machineConfig = {
  image,
  guest: { cpu_kind: "shared", cpus: 1, memory_mb: 512 },
  env: {
    DISCORD_BOT_TOKEN: config.token,
    DISCORD_APPLICATION_ID: config.applicationId,
    DISCORD_GUILD_ID: config.guildId,
    DISCORD_CHANNEL_ID: config.channelId,
    DISCORD_USER_ID: config.userId,
    DISCORD_LUX_ORIGIN: config.origin,
    DISCORD_LUX_API_TOKEN: config.luxToken,
    DISCORD_STATE_PATH: "/data/discord.sqlite",
  },
  metadata: { lux_service: "discord" },
  mounts: [{ volume: volume.id, path: "/data" }],
  restart: { policy: "on-failure", max_retries: 10 },
  auto_destroy: false,
  services: [],
};
let machine: Machine;
if (existing[0]) {
  // Stop before update so two processes never consume the same commands.
  if (existing[0].state !== "stopped") {
    await fly(`/machines/${existing[0].id}/stop`, "POST", {
      signal: "SIGTERM",
      timeout: "30s",
    });
    for (let i = 0; i < 30; i++) {
      const current = await fly<Machine>(`/machines/${existing[0].id}`);
      if (current.state === "stopped") break;
      if (i === 29) throw new Error("Discord machine did not stop.");
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  machine = await fly<Machine>(`/machines/${existing[0].id}`, "POST", {
    config: machineConfig,
  });
} else {
  machine = await fly<Machine>("/machines", "POST", {
    name: "lux-discord",
    region: volume.region,
    config: machineConfig,
  });
}
if (machine.state !== "started")
  await fly(`/machines/${machine.id}/start`, "POST");
for (let attempt = 0; attempt < 60; attempt++) {
  const current = await fly<Machine>(`/machines/${machine.id}`);
  if (current.state === "started") break;
  if (attempt === 59) throw new Error("Discord machine did not start.");
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
console.log(
  `Discord machine: ${machine.id}. Volume: ${volume.id}. Image: ${image}.`,
);
console.log(
  "One shared CPU, 512 MB RAM, one 1 GB volume. No automatic scaling. Use Fly machine stop to pause this service.",
);
