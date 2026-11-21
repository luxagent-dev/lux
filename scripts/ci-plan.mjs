import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, globSync } from "node:fs";
import { resolve, relative, dirname } from "node:path";
import ts from "typescript";

const args = process.argv.slice(2);
const rootIndex = args.indexOf("--root");
const root = resolve(rootIndex < 0 ? "." : args[rootIndex + 1]);
const changeIndex = args.indexOf("--changed");
const baseIndex = args.indexOf("--base");
const git = (...values) =>
  execFileSync("git", values, { cwd: root, encoding: "utf8" });
const changed =
  changeIndex >= 0
    ? args.slice(changeIndex + 1)
    : (() => {
        if (baseIndex < 0 || !/^[a-f0-9]{40}$/.test(args[baseIndex + 1]))
          throw new Error(
            "Supply an exact --base commit or explicit --changed paths.",
          );
        return git(
          "diff",
          "--no-renames",
          "--name-only",
          "-z",
          args[baseIndex + 1],
          "HEAD",
        )
          .split("\0")
          .filter(Boolean);
      })();
const packageJson = JSON.parse(
  readFileSync(resolve(root, "package.json"), "utf8"),
);
const filesFor = (script) =>
  (packageJson.scripts[script].match(/test\/[^\s]+\.ts/g) || [])
    .flatMap((path) => globSync(path, { cwd: root }))
    .sort();
const unit = filesFor("test");
const browser = filesFor("test:browser");
if (!unit.length || !browser.length)
  throw new Error("The test inventory is empty.");
const source = git(
  "ls-files",
  "--cached",
  "--others",
  "--exclude-standard",
  "-z",
)
  .split("\0")
  .filter((path) => /\.[cm]?[jt]sx?$/.test(path));
const known = new Set(source);
const graph = new Map();
const opaque = new Set();
const configPath = ts.findConfigFile(root, ts.sys.fileExists);
const options = configPath
  ? ts.parseJsonConfigFileContent(
      ts.readConfigFile(configPath, ts.sys.readFile).config,
      ts.sys,
      root,
    ).options
  : {
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      module: ts.ModuleKind.ESNext,
    };
for (const file of source) {
  if (!existsSync(resolve(root, file))) continue;
  const text = readFileSync(resolve(root, file), "utf8");
  const dependencies = new Set();
  for (const specifier of ts.preProcessFile(text, true, true).importedFiles) {
    const resolved = ts.resolveModuleName(
      specifier.fileName,
      resolve(root, file),
      options,
      ts.sys,
    ).resolvedModule?.resolvedFileName;
    if (resolved && known.has(relative(root, resolved)))
      dependencies.add(relative(root, resolved));
  }
  const syntax = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (node) => {
    // Test launchers and readFile/new URL references are dependencies too.
    if (ts.isStringLiteralLike(node) && /\.[cm]?[jt]sx?$/.test(node.text)) {
      for (const candidate of [
        resolve(root, dirname(file), node.text),
        resolve(root, node.text),
      ]) {
        const path = relative(root, candidate);
        if (known.has(path)) dependencies.add(path);
      }
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      !ts.isStringLiteralLike(node.arguments[0])
    ) {
      const argument = node.arguments[0];
      // Locked external packages are covered by the lockfile fallback.
      const resolvedExternal =
        ts.isCallExpression(argument) &&
        argument.arguments[0] &&
        ts.isStringLiteralLike(argument.arguments[0]) &&
        !argument.arguments[0].text.startsWith(".");
      if (!resolvedExternal) opaque.add(file);
    }
    ts.forEachChild(node, visit);
  };
  visit(syntax);
  graph.set(file, dependencies);
}
const reasons = changed.filter(
  (file) =>
    !/\.md$/i.test(file) &&
    (!/^(src|web|test)\//.test(file) ||
      !known.has(file) ||
      !existsSync(resolve(root, file))),
);
const full = reasons.length > 0;
const affected = new Set(changed);
let progressed = true;
while (progressed) {
  progressed = false;
  for (const [file, dependencies] of graph) {
    if (
      !affected.has(file) &&
      (opaque.has(file) ||
        [...dependencies].some((dependency) => affected.has(dependency)))
    ) {
      affected.add(file);
      progressed = true;
    }
  }
}
const plan = {
  full,
  reason: full
    ? `Conservative fallback: ${reasons.join(", ")}`
    : "Transitive source and runtime dependencies",
  changed,
  unit: full ? unit : unit.filter((file) => affected.has(file)),
  browser:
    full || changed.some((file) => file.startsWith("web/"))
      ? browser
      : browser.filter((file) => affected.has(file)),
};
console.log(JSON.stringify(plan, null, 2));
