import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import * as z from "zod";
import { MODEL_IDS, DEFAULT_MODEL, modelProvider } from "./models.ts";
import { acceptedModel } from "./model-command.ts";

const schema = z.object({ model: z.enum(MODEL_IDS).optional() }).strict();
const path = () =>
  join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "lux",
    "models.json",
  );
export async function localModelPreferences() {
  try {
    return schema.parse(JSON.parse(await readFile(path(), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}
export async function localModelCommand(args: string[]) {
  if (args.filter((arg) => arg === "--local").length !== 1)
    throw Error("Supply --local once.");
  const words = args.filter((arg) => arg !== "--local");
  const [command, operation, key, value] = words;
  if (
    command !== "config" ||
    key !== "default-model" ||
    !["get", "set", "unset"].includes(operation || "") ||
    words.length !== (operation === "set" ? 4 : 3)
  )
    throw Error("Use config get|set|unset default-model [model] --local.");
  const file = path();
  if (operation === "set") {
    const model = acceptedModel(value!);
    if (modelProvider(model) !== "openai")
      throw Error(
        "Standalone runs currently support OpenAI models. Use the connected model command for Claude or Gemini.",
      );
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ model }) + "\n", {
        mode: 0o600,
      });
      await rename(temporary, file);
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  } else if (operation === "unset")
    await unlink(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  console.log(
    JSON.stringify({
      scope: "local",
      model: (await localModelPreferences()).model || DEFAULT_MODEL,
    }),
  );
  return 0;
}
