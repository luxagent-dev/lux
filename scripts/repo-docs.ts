// Check what readers can follow. Whether the prose matches the product is a
// review decision. Never execute a contributor's command examples here.
import { posix } from "node:path";
import GithubSlugger from "github-slugger";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";
import { visit } from "unist-util-visit";
import { repository } from "../src/repository.ts";

const dev = `https://github.com/${repository}/blob/dev/`;
const guide = "CONTRIBUTING.md#keeping-docs-current";
const template = ".github/pull_request_template.md";
const requiredLinks = new Map([
  ["README.md", "ROADMAP.md"],
  ["CONTRIBUTING.md", "ROADMAP.md"],
  ["AGENTS.md", guide],
  [template, guide],
]);

function destination(file: string, link: string) {
  const [address = "", hash = ""] = link.split("#");
  const [path = ""] = address.split("?");
  const target = !path
    ? file
    : path.startsWith("/")
      ? posix.normalize(path.slice(1))
      : posix.join(posix.dirname(file), path);
  return { target: decodeURIComponent(target), hash: decodeURIComponent(hash) };
}

export function repositoryDocProblems(
  documents: Record<string, string>,
  files: Set<string>,
  scripts: Record<string, string>,
): string[] {
  const problems: string[] = [];
  const paths = [...files];
  const pages = new Map(
    Object.entries(documents).map(([file, text]) => {
      const tree = fromMarkdown(text);
      const slugger = new GithubSlugger();
      const headings = new Set<string>();
      const definitions = new Map<string, string>();
      visit(tree, "heading", (node) => {
        headings.add(slugger.slug(toString(node)));
      });
      visit(tree, "definition", (node) => {
        if (!definitions.has(node.identifier))
          definitions.set(node.identifier, node.url);
      });
      return [file, { tree, headings, definitions }] as const;
    }),
  );

  for (const [file, { tree, definitions }] of pages) {
    if (!documents[file]?.trim()) problems.push(`${file} is missing or empty.`);
    const required = requiredLinks.get(file);
    let found = false;
    visit(tree, (node) => {
      const at = `${file}:${node.position?.start.line}`;
      if (
        node.type === "inlineCode" ||
        (node.type === "code" && /^(sh|bash|shell)$/.test(node.lang ?? ""))
      ) {
        for (const [, name] of node.value.matchAll(
          /\bbun run ([\w.][\w./:-]*)/g,
        )) {
          if (!name || Object.hasOwn(scripts, name)) continue;
          if (name.includes("/")) {
            if (!files.has(posix.normalize(name)))
              problems.push(`${at} missing command file: ${name}`);
          } else {
            problems.push(`${at} unknown script: bun run ${name}`);
          }
        }
        for (const [, path] of node.value.matchAll(
          /\bnode (?:--test )?((?:scripts|test)\/[\w./-]+\.[cm]?[jt]s)\b/g,
        ))
          if (path && !files.has(path))
            problems.push(`${at} missing command file: ${path}`);
        return;
      }
      if (
        node.type !== "link" &&
        node.type !== "linkReference" &&
        node.type !== "image" &&
        node.type !== "imageReference"
      )
        return;
      const url = "url" in node ? node.url : definitions.get(node.identifier);
      if (!url) {
        problems.push(`${at} empty link.`);
        return;
      }
      // Template links need absolute URLs because they appear in PR bodies.
      const link = url.startsWith(dev) ? "/" + url.slice(dev.length) : url;
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(link)) return;
      if (file === template && !url.startsWith(dev)) {
        problems.push(
          `${at} use an absolute repository link in the PR template: ${url}`,
        );
        return;
      }
      let location;
      try {
        location = destination(file, link);
      } catch {
        problems.push(`${at} invalid URL encoding: ${url}`);
        return;
      }
      const { target, hash } = location;
      if (
        (node.type === "link" || node.type === "linkReference") &&
        toString(node).trim() &&
        (required === target || required === `${target}#${hash}`)
      )
        found = true;
      const anchors = pages.get(target)?.headings;
      const directory = target.replace(/\/?$/, "/");
      if (
        !files.has(target) &&
        !paths.some((name) => name.startsWith(directory))
      )
        problems.push(`${at} missing target: ${url}`);
      else if (hash && anchors && !anchors.has(hash))
        problems.push(`${at} missing heading: ${url}`);
    });
    if (required && !found)
      problems.push(`${file} needs a link to ${required}.`);
  }
  return problems;
}
