import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";

// A fresh runner cannot reuse intermediate layers. Keep them on machines
// that can, including the Mac mini.
const fresh = process.env.RUNNER_ENVIRONMENT === "github-hosted";

async function podman(...args) {
  const [status, signal] = await once(
    spawn("podman", args, { stdio: "inherit" }),
    "close",
  );
  if (status !== 0)
    throw Error(`podman ${args[0]} failed (${signal || status}).`);
}

// Compose will need both images as soon as the server is built. Pull them
// during the build without starting any containers or creating volumes.
const { services } = parse(await readFile("compose.yaml", "utf8"));
await Promise.all([
  podman(
    "build",
    // Its containers go away with the machine, so nobody has to wait for that.
    ...(fresh ? ["--jobs=2", "--layers=false", "--rm=false"] : []),
    "-f",
    "Containerfile",
    "--ignorefile",
    "Containerfile.dockerignore",
    "-t",
    "localhost/lux-server:dev",
    ".",
  ),
  ...(fresh
    ? [services.database, services.evidence].map(({ image }) =>
        podman("pull", image),
      )
    : []),
]);
