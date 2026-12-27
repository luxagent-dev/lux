import { spawn } from "node:child_process";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { build, context } from "esbuild";

const watching = process.argv.includes("--watch");
await mkdir("dist/web", { recursive: true });
await copyFile(
  createRequire(import.meta.url).resolve("@cloudflare/kumo/styles/standalone"),
  "dist/web/kumo.css",
);
const options = {
  entryPoints: ["web/main.tsx"],
  entryNames: "app",
  outdir: "dist/web",
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  metafile: true,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2023",
  minify: !watching,
  define: {
    "process.env.LUX_BUILD_SOURCE_SHA": JSON.stringify(
      process.env.LUX_BUILD_SOURCE_SHA ||
        process.env.VERCEL_GIT_COMMIT_SHA ||
        "local",
    ),
    "process.env.NODE_ENV": JSON.stringify(
      watching ? "development" : "production",
    ),
  },
};

if (watching) {
  const builder = await context(options);
  await builder.watch();
  // One watcher owns captures for the whole dev session, with coalesced work.
  // Both run on Node, like the production server, whatever started this script.
  const thumbnails = spawn(
    "node",
    ["scripts/design-thumbnails.ts", "--watch"],
    { stdio: "inherit" },
  );
  const next = spawn(
    "node",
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
    void builder.dispose();
    thumbnails.kill(signal || "SIGTERM");
    if (signal) next.kill(signal);
  };
  process.on("SIGINT", () => close("SIGINT"));
  process.on("SIGTERM", () => close("SIGTERM"));
  const code = await new Promise((resolve) =>
    next.once("exit", (code) => resolve(code ?? 1)),
  );
  close();
  process.exitCode = code;
} else {
  const result = await build(options);
  await writeFile("dist/web/meta.json", JSON.stringify(result.metafile));
  // Zod and the cron parser load with the screens that use them, not with
  // the first workspace load.
  const outputs = result.metafile.outputs;
  const initial = new Set();
  const visit = (file) => {
    if (initial.has(file) || !outputs[file]) return;
    initial.add(file);
    for (const item of outputs[file].imports)
      if (item.kind === "import-statement") visit(item.path);
  };
  visit("dist/web/app.js");
  for (const name of ["zod", "croner"])
    if (
      [...initial].some((file) =>
        Object.keys(outputs[file].inputs).some((input) =>
          input.includes(`node_modules/${name}/`),
        ),
      )
    )
      throw new Error(
        `The first workspace load imports ${name}. Move browser helpers out of the modules that use it.`,
      );
}
