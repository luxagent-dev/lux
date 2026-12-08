import { randomBytes } from "node:crypto";
import { podman } from "./podman.ts";

// Files that Podman itself reads, such as a seccomp profile, or that a
// container mounts by path. Podman reads them on the engine host, which is a
// virtual machine on macOS and Windows, so there the file goes into a Podman
// volume and is named by its path inside the engine host. On Linux the
// engine reads the file directly.

export const enginesInVirtualMachine = () => process.platform !== "linux";

// Copies the file at `source` into `volume` as `file`, and returns its path on
// the engine host. The volume is made if missing and labeled for `instance`,
// so removing an instance's volumes removes it. `helperImage` must already
// be present; nothing is pulled.
export async function installEngineFile({
  instance,
  volume: name,
  source,
  file,
  helperImage,
}: {
  instance: string;
  volume: string;
  source: string;
  file: string;
  helperImage: string;
}) {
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
    throw new Error(`The volume ${name} belongs to something else.`);
  const installer = `${name}-install-${randomBytes(4).toString("hex")}`;
  await podman([
    "create",
    "--pull=never",
    "--name",
    installer,
    "--label",
    `lux_instance=${instance}`,
    "--label",
    "lux_role=file-install",
    "--volume",
    `${name}:/install`,
    helperImage,
    "true",
  ]);
  try {
    await podman(["cp", source, `${installer}:/install/${file}`]);
  } finally {
    await podman(["rm", "--force", installer]);
  }
  return `${volume.Mountpoint}/${file}`;
}

// Workers start with Chromium's seccomp profile, kept in the instance's
// security volume.
export const installSeccompVolume = (
  instance: string,
  source: string,
  helperImage: string,
) =>
  installEngineFile({
    instance,
    volume: `${instance}-security`,
    source,
    file: "chromium-seccomp.json",
    helperImage,
  });
