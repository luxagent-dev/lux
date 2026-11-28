import { readFile, mkdir, writeFile } from "node:fs/promises";
import { installClis } from "./cli-install.ts";
import { CLI_BIN } from "./cli-catalog.ts";
async function main() {
  const ids = JSON.parse(
    await readFile("/workspace/lux-cli/selection.json", "utf8"),
  );
  await mkdir("/workspace/outputs", { recursive: true });
  try {
    const tools = await installClis(ids, CLI_BIN);
    await writeFile(
      "/workspace/outputs/cli-setup.json",
      JSON.stringify({ ready: true, tools }),
    );
  } catch (error) {
    await writeFile(
      "/workspace/outputs/cli-setup.json",
      JSON.stringify({
        ready: false,
        error:
          error instanceof Error ? error.message : "CLI installation failed.",
      }),
    );
    throw error;
  }
}
void main();
