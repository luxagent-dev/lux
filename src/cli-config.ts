import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type * as z from "zod";

// Settings the lux command keeps for this computer user. Files are private to
// the user because some hold API tokens.
export function cliConfigPath(name: string) {
  return join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "lux",
    name,
  );
}

export async function readCliConfig<T>(name: string, schema: z.ZodType<T>) {
  let text: string;
  try {
    text = await readFile(cliConfigPath(name), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return schema.parse(JSON.parse(text));
}

export async function writeCliConfig(name: string, value: unknown) {
  const file = cliConfigPath(name);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value) + "\n", { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await removeFile(temporary);
  }
}

export async function removeCliConfig(name: string) {
  return removeFile(cliConfigPath(name));
}

async function removeFile(file: string) {
  try {
    await unlink(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
