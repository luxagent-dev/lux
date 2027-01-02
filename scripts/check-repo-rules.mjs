// Repository rules that used to live as prose in AGENTS.md.
// Failure cases this catches:
// - a script, workflow, or package script runs the Docker CLI instead of Podman;
// - customer text names the npm package, which is an empty placeholder;
// - a change adds a Markdown file (tracked, or untracked and not ignored);
// - a repository guide loses a link or mentions a retired command;
// - the dashboard calls an API path that agents cannot reach through MCP;
// - an operation has no recorded decision for company workspaces, or the
//   server enforces something other than that decision;
// - a route answers without a log line that explains a failure;
// - a change commits PR evidence or a large screenshot or video.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { repositoryFiles, repositoryMediaProblems } from "./repo-media.mjs";
import { repositoryDocProblems } from "./repo-docs.ts";
import { customerGuide } from "../src/customer-guide.ts";
import {
  workspaceAccess,
  workspaceAccessContract,
} from "../src/workspace-access.ts";

const root = new URL("..", import.meta.url).pathname;
const problems = [];

function files(directory, pattern) {
  return readdirSync(join(root, directory), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)));
}

function lineOf(source, index) {
  return source.slice(0, index).split("\n").length;
}

// The luxagent npm package is an empty placeholder that holds the name, so
// installing it gives people nothing. Delete this rule once the command line
// tool is released there.
const NPM_PACKAGE =
  /(?:(?<![\w./-])|\bnpmjs\.com\/package\/)luxagent\b(?!-dev|\.dev)/g;
for (const file of [
  "README.md",
  "DEPLOYMENT.md",
  ...files("app", /\.tsx?$/),
  ...files("content", /\.md$/),
  ...files("docs/content", /\.mdx$/),
  ...files("src", /\.ts$/),
  ...files("web", /\.tsx?$/),
]) {
  const source = readFileSync(join(root, file), "utf8");
  for (const match of source.matchAll(NPM_PACKAGE))
    problems.push(
      `${file}:${lineOf(source, match.index)} the luxagent npm package is an empty placeholder. Point to a clone of the repository.`,
    );
}

// Podman only. Image references such as docker.io/... are fine.
const DOCKER_CLI = /(^|[\s"'`;&|(])docker(?=["'`]|\s+[a-z-]+)(?!\.io)/gm;
for (const file of [
  "package.json",
  ...files("scripts", /\.(m?[jt]s|sh)$/),
  ...files("src", /\.(m?[jt]s|sh)$/),
  ...files("test", /\.(m?[jt]s|sh)$/),
  ...files(".github", /\.ya?ml$/),
]) {
  if (file === "scripts/check-repo-rules.mjs") continue;
  const source = readFileSync(join(root, file), "utf8");
  for (const match of source.matchAll(DOCKER_CLI))
    problems.push(
      `${file}:${lineOf(source, match.index)} use podman, not docker.`,
    );
}

// Every route writes one log line that says why a request failed, or is listed
// here with the reason it does not need to.
const ROUTES_WITHOUT_REQUEST_LOGS = {
  "app/llms.txt/route.ts": "Static text.",
  "app/(public)/blog/rss.xml/route.ts": "Static text.",
  "app/markdown/[...path]/route.ts": "Static text.",
  "app/api/route.ts": "Reuses a route that logs.",
  "app/api/health/route.ts": "Fixed liveness answer.",
  "app/design/screens.json/route.ts": "Static design data.",
  "app/.well-known/oauth-authorization-server/route.ts": "Static metadata.",
  "app/.well-known/oauth-protected-resource/[[...path]]/route.ts":
    "Static metadata.",
  "app/api/release/discord/route.ts": "Called only by the release workflow.",
  "app/api/release/migrate/route.ts": "Called only by the release workflow.",
  "app/sso/start/route.ts": "Logs its own failures.",
  "app/sso/callback/route.ts": "Logs its own failures.",
};
for (const file of files("app", /^route\.ts$/))
  if (
    !(file in ROUTES_WITHOUT_REQUEST_LOGS) &&
    !/\b(requestDiagnostics|withIntegrationWorkspace)\(/.test(
      readFileSync(join(root, file), "utf8"),
    )
  )
    problems.push(
      `${file} hides its failures. Wrap its handler in requestDiagnostics.`,
    );

// Keep repository guidance in these files. Review evidence belongs on the PR.
const MARKDOWN = new Set([
  ".github/pull_request_template.md",
  "AGENTS.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "DEPLOYMENT.md",
  "DESIGN.md",
  "README.md",
  "ROADMAP.md",
  "SECURITY.md",
]);
const listed = repositoryFiles(root);
for (const file of listed)
  // The blog and guides are built from these files.
  if (
    file.endsWith(".md") &&
    !MARKDOWN.has(file) &&
    !file.startsWith("content/")
  )
    problems.push(
      `${file} adds a Markdown file. Put the content in code, a test, or your reply.`,
    );

const documents = Object.fromEntries(
  [...MARKDOWN].map((file) => [
    file,
    listed.has(file) ? readFileSync(join(root, file), "utf8") : "",
  ]),
);
problems.push(
  ...repositoryDocProblems(
    documents,
    listed,
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts,
  ),
);
problems.push(...repositoryMediaProblems(root, listed));

// Agent parity: every API path the dashboard calls is an MCP operation, or is
// listed here with the reason agents should not have it.
const DASHBOARD_ONLY = {
  "/workspace/profile":
    "Only the signed-in person can change their displayed name and photo. Tokens cannot represent them here.",
  "/runs/{id}/revision": "Existing gap before this check.",
  "/deployments/github/installations/{id}": "Existing gap before this check.",
  "/integrations/github/start": "Browser OAuth redirect.",
  "/integrations/linear/start": "Browser OAuth redirect.",
  "/integrations/notifications/{id}/start": "Browser OAuth redirect.",
  "/findings/team/members/{id}": "Existing gap before this check.",
  "/alert-emails":
    "The person who got the email decides. Their link is the credential, so agents must not use it.",
  "/operator/admins/{id}": "Published as /operator/admins/{userId}.",
  "/operator/accounts/{id}/allowance":
    "Published as /operator/accounts/{userId}/allowance.",
  "/operator/benchmarks/{id}":
    "Only a signed-in platform admin may review and mark a run.",
  "/operator/benchmarks/results/{id}":
    "Its comments and description are untrusted text, kept away from agents.",
  "/operator/logs/open": "Operator console, not a customer operation.",
  "/account/billing/checkout":
    "A person pays in Stripe checkout. Agents can read the balance and spend credits.",
};
const operations = new Set(customerGuide.operations.map(([, path]) => path));
const used = new Set();
// Reads the template literal or string that starts at `start` and returns the
// API paths it can name, plus where it ends.
function readPaths(source, start) {
  const quote = source[start];
  if (quote !== "`") {
    const end = source.indexOf(quote, start + 1);
    return { end, paths: [source.slice(start + 1, end)] };
  }
  // Template: literal text and ${...} expressions, which may nest templates.
  const parts = [];
  let text = "";
  let index = start + 1;
  while (source[index] !== "`") {
    if (source.startsWith("${", index)) {
      let depth = 1;
      const from = (index += 2);
      while (depth) {
        if (source[index] === "`") index = readPaths(source, index).end;
        else if (source[index] === "{") depth++;
        else if (source[index] === "}") depth--;
        index++;
      }
      parts.push(text, { expression: source.slice(from, index - 1) });
      text = "";
    } else text += source[index++];
  }
  parts.push(text);
  let paths = [""];
  for (const part of parts) {
    if (typeof part === "string") {
      paths = paths.map((path) => path + part);
      continue;
    }
    // An expression after "/" is a segment: a choice between string literals
    // is each literal, anything else an id. Elsewhere it is a query suffix.
    const segment = paths[0].endsWith("/");
    const literals = [
      ...part.expression.matchAll(/[?:]\s*["']([\w-]+)["']/g),
    ].map((match) => match[1]);
    const choice = /\?/.test(part.expression) && literals.length >= 2;
    paths = paths.flatMap((path) =>
      !segment
        ? [path + "?"]
        : choice
          ? literals.map((literal) => path + literal)
          : [path + "{id}"],
    );
  }
  return { end: index, paths };
}

// The demo app serves its own fake API; route handlers are server code. The
// homepage's content is words, and the code it quotes is never run.
for (const file of [...files("web", /\.tsx?$/), ...files("app", /\.tsx?$/)]) {
  if (
    /^app\/(demo|homepage\/content)\//.test(file) ||
    /(^|\/)route\.ts$/.test(file)
  )
    continue;
  const source = readFileSync(join(root, file), "utf8");
  for (const match of source.matchAll(/[`"']\/api[/`"']/g))
    for (const path of readPaths(source, match.index).paths.map(
      (path) =>
        path.replace(/^\/api(\/v1)?/, "").replace(/[?#].*$|\/$/g, "") || "/",
    )) {
      used.add(path);
      if (!operations.has(path) && !(path in DASHBOARD_ONLY))
        problems.push(
          `${file}:${lineOf(source, match.index)} the dashboard calls /api${path}, which is not an MCP operation. Add it to customerGuide.operations or to DASHBOARD_ONLY with a reason.`,
        );
    }
}
for (const path of Object.keys(DASHBOARD_ONLY))
  if (operations.has(path) || !used.has(path))
    problems.push(
      `scripts/check-repo-rules.mjs: remove ${path} from DASHBOARD_ONLY; it is no longer dashboard-only.`,
    );

// Consumer and enterprise parity: each operation states who may use it in a
// company workspace, and the server must enforce exactly that.
const contract = "src/workspace-access.ts";
const published = new Set();
for (const [method, path] of customerGuide.operations) {
  const key = `${method} ${path}`;
  published.add(key);
  const declared = workspaceAccessContract[key];
  if (!declared) {
    problems.push(
      `${contract}: ${key} has no company workspace decision. Decide which roles may use it, whether it acts for the person instead of the open workspace, and which workspace policy applies.`,
    );
    continue;
  }
  for (const prefix of ["/api", "/api/v1"]) {
    const actual = workspaceAccess(method, path, prefix);
    if (JSON.stringify(declared) !== JSON.stringify(actual))
      problems.push(
        `${contract}: ${key} is declared ${JSON.stringify(declared)}, but ${method} ${prefix}${path} enforces ${JSON.stringify(actual)}. Change whichever one is wrong.`,
      );
  }
}
for (const key of Object.keys(workspaceAccessContract))
  if (!published.has(key))
    problems.push(
      `${contract}: remove ${key}; it is not a published operation.`,
    );

if (problems.length) {
  console.error(problems.join("\n"));
  console.error(`\n${problems.length} repository rule problems.`);
  process.exit(1);
}
