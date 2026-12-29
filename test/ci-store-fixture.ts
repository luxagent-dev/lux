// Builds a real CI artifact store for tests that start queue scripts.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { put } from "../scripts/ci-store.mjs";

// artifacts: { "<run id>/<name>": { "<relative path>": contents } }
export async function ciStore(
  directory: string,
  artifacts: Record<string, Record<string, unknown>> = {},
) {
  const store = await mkdtemp(join(directory, "ci-store-"));
  await mkdir(store + "-control", { mode: 0o700 });
  const previous = process.env.LUX_CI_STORE;
  process.env.LUX_CI_STORE = store;
  try {
    for (const [key, files] of Object.entries(artifacts)) {
      const [run, name] = key.split("/");
      const source = await mkdtemp(join(directory, "ci-store-source-"));
      for (const [path, contents] of Object.entries(files)) {
        await mkdir(dirname(join(source, path)), { recursive: true });
        await writeFile(
          join(source, path),
          typeof contents === "string" || Buffer.isBuffer(contents)
            ? contents
            : JSON.stringify(contents),
        );
      }
      await put(
        { name, path: ".", retentionDays: 1, ifNoFilesFound: "error" },
        { run: Number(run), attempt: 1, cwd: source },
      );
      await rm(source, { recursive: true, force: true });
    }
  } finally {
    if (previous === undefined) delete process.env.LUX_CI_STORE;
    else process.env.LUX_CI_STORE = previous;
  }
  return store;
}
