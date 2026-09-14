import { watch } from "node:fs";
import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import ts from "typescript";

async function build() {
  await mkdir("public", { recursive: true });
  const source = await readFile("web/app.ts", "utf8");
  await Promise.all([
    writeFile(
      "public/app.js",
      ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2023,
          module: ts.ModuleKind.ESNext,
        },
      }).outputText,
    ),
    copyFile("web/style.css", "public/style.css"),
  ]);
}

await build();
if (process.argv.includes("--watch")) {
  let pending = Promise.resolve();
  const watchers = ["web/app.ts", "web/style.css"].map((file) =>
    watch(file, () => {
      pending = pending.then(build).catch((error) => console.error(error));
    }),
  );
  const next = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "dev",
      ...process.argv.slice(2).filter((arg) => arg !== "--watch"),
    ],
    { stdio: "inherit" },
  );
  let closed = false;
  const close = (signal) => {
    if (closed) return;
    closed = true;
    for (const watcher of watchers) watcher.close();
    if (signal) next.kill(signal);
  };
  process.on("SIGINT", () => close("SIGINT"));
  process.on("SIGTERM", () => close("SIGTERM"));
  const code = await new Promise((resolve) =>
    next.once("exit", (code) => resolve(code ?? 1)),
  );
  close();
  process.exitCode = code;
}
