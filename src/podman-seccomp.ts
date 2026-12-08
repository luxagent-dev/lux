import { randomBytes } from "node:crypto";
import { podman } from "./podman.ts";

// Workers start with Chromium's seccomp profile. Podman reads the profile on
// the engine host, which is a virtual machine on macOS and Windows, so there
// the profile goes into a Podman volume and workers name its path inside the
// engine host. On Linux the engine reads the file directly.

export const enginesInVirtualMachine = () => process.platform !== "linux";

// Copies the profile at `source` into the volume `${instance}-security`, made
// if missing and labeled for `instance`, and returns its path on the engine
// host. `helperImage` must already be present; nothing is pulled.
export async function installSeccompVolume(
  instance: string,
  source: string,
  helperImage: string,
) {
  const name = `${instance}-security`;
  const inspect = async () =>
    (
      JSON.parse(
        await podman(["volume", "inspect", name]).catch(() => "[]"),
      ) as { Mountpoint: string; Labels?: Record<string, string> }[]
    )[0];
  let volume = await inspect();
  if (!volume) {
    await podman([
      "volume",
      "create",
      "--label",
      `lux_instance=${instance}`,
      name,
    ]);
    volume = await inspect();
  }
  if (
    !volume ||
    volume.Labels?.lux_instance !== instance ||
    !volume.Mountpoint.startsWith("/")
  )
    throw new Error("The security profile volume belongs to something else.");
  const installer = `${instance}-security-install-${randomBytes(4).toString("hex")}`;
  await podman([
    "create",
    "--pull=never",
    "--name",
    installer,
    "--label",
    `lux_instance=${instance}`,
    "--label",
    "lux_role=security-install",
    "--volume",
    `${name}:/profile`,
    helperImage,
    "true",
  ]);
  try {
    await podman(["cp", source, `${installer}:/profile/chromium-seccomp.json`]);
  } finally {
    await podman(["rm", "--force", installer]);
  }
  return `${volume.Mountpoint}/chromium-seccomp.json`;
}
