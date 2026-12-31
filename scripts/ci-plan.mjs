import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, globSync } from "node:fs";
import { resolve, relative, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

export function testInventory(root = process.cwd()) {
  const { scripts } = JSON.parse(
    readFileSync(resolve(root, "package.json"), "utf8"),
  );
  const filesFor = (name) =>
    [
      ...new Set(
        (scripts[name]?.match(/test\/[^\s]+\.ts/g) || []).flatMap((path) =>
          globSync(path, { cwd: root }),
        ),
      ),
    ].sort();
  return {
    unit: filesFor("test"),
    feedback: scripts["test:feedback"]
      ? filesFor("test:feedback")
      : filesFor("test"),
    browser: filesFor("test:browser"),
    hosted: filesFor("test:hosted-browser"),
    ui: filesFor("test:ui"),
    // A release leaves these out. scripts/outside-tests.mjs runs them.
    outside: filesFor("test:outside"),
  };
}

// Feedback and integration use the same graph. Integration consumes only `ui`;
// its core, unit, and hosted inventories always remain complete.
export function dependencyPlan({ root = process.cwd(), changed }) {
  root = resolve(root);
  assert(
    Array.isArray(changed) && changed.every((file) => typeof file === "string"),
  );
  const git = (...values) =>
    execFileSync("git", values, { cwd: root, encoding: "utf8" });
  const { unit, browser, ui } = testInventory(root);
  assert(unit.length && browser.length, "The test inventory is empty.");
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
  // The docs are their own app, which scripts/ci-docs.mjs checks. Nothing else
  // uses them, not even a file whose imports are unknown.
  const relevant = changed.filter((file) => !file.startsWith("docs/"));
  const reasons = relevant.filter(
    (file) =>
      !/\.md$/i.test(file) &&
      (!/^(src|web|app|test)\//.test(file) ||
        !known.has(file) ||
        !existsSync(resolve(root, file))),
  );
  if (reasons.length)
    return {
      full: true,
      reason: `Conservative fallback: ${reasons.join(", ")}`,
      changed,
      unit,
      browser,
      ui,
    };

  const ts = createRequire(import.meta.url)("typescript");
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
    const syntax = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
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
  const affected = new Set(relevant);
  let progressed = relevant.length > 0;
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

  const rendered = [...affected].some((file) => /^(web|app)\//.test(file));
  return {
    full: false,
    reason: "Transitive source and runtime dependencies",
    changed,
    unit: unit.filter((file) => affected.has(file)),
    browser: rendered ? browser : browser.filter((file) => affected.has(file)),
    ui: rendered ? ui : ui.filter((file) => affected.has(file)),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf("--root");
  const root = resolve(rootIndex < 0 ? "." : args[rootIndex + 1]);
  const changeIndex = args.indexOf("--changed");
  const baseIndex = args.indexOf("--base");
  const changed =
    changeIndex >= 0
      ? args.slice(changeIndex + 1)
      : (() => {
          assert(
            baseIndex >= 0 && /^[a-f0-9]{40}$/.test(args[baseIndex + 1]),
            "Supply an exact --base commit or explicit --changed paths.",
          );
          return execFileSync(
            "git",
            [
              "diff",
              "--no-renames",
              "--name-only",
              "-z",
              args[baseIndex + 1],
              "HEAD",
            ],
            { cwd: root, encoding: "utf8" },
          )
            .split("\0")
            .filter(Boolean);
        })();
  console.log(JSON.stringify(dependencyPlan({ root, changed }), null, 2));
}
