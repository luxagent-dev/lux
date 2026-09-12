import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import ts from "typescript";
await mkdir("public", { recursive: true });
const source = await readFile("web/app.ts", "utf8");
await writeFile(
  "public/app.js",
  ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText,
);
await copyFile("web/style.css", "public/style.css");
