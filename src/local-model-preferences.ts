import { modelInput } from "./model-input.ts";
import * as z from "zod";
import {
  readCliConfig,
  removeCliConfig,
  writeCliConfig,
} from "./cli-config.ts";
import { DEFAULT_MODEL, modelProvider } from "./models.ts";
import { acceptedModel } from "./model-command.ts";

const schema = z.object({ model: modelInput.optional() }).strict();
const FILE = "models.json";
export async function localModelPreferences() {
  return (await readCliConfig(FILE, schema)) || {};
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
  if (operation === "set") {
    const model = acceptedModel(value!);
    if (modelProvider(model) !== "openai")
      throw Error(
        "Standalone runs currently support OpenAI models. Use the connected model command for Claude or Gemini.",
      );
    await writeCliConfig(FILE, { model });
  } else if (operation === "unset") await removeCliConfig(FILE);
  console.log(
    JSON.stringify({
      scope: "local",
      model: (await localModelPreferences()).model || DEFAULT_MODEL,
    }),
  );
  return 0;
}
