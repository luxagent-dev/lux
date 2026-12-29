import assert from "node:assert/strict";
import test from "node:test";
import { repositoryDocProblems } from "../scripts/repo-docs.ts";

const docs = {
  "README.md": "[Goals][plan]\n\n[plan]: ./ROADMAP.md\n\n`bun run lux`",
  "ROADMAP.md": "# Our plan\n\n[Today](README.md)",
  "CONTRIBUTING.md": "## Keeping docs current\n\n[Goals](ROADMAP.md)",
  "AGENTS.md": "[Guide](CONTRIBUTING.md#keeping-docs-current)",
  ".github/pull_request_template.md":
    "[Guide](https://github.com/luxagent-dev/lux/blob/dev/CONTRIBUTING.md#keeping-docs-current)",
};

function check(changes: Record<string, string> = {}) {
  const pages = { ...docs, ...changes };
  return repositoryDocProblems(
    pages,
    new Set([
      ...Object.keys(pages),
      "app/(public)/page.tsx",
      "scripts/docs-api.ts",
    ]),
    { lux: "node scripts/lux.ts" },
  );
}

test("the roadmap must be reachable through a rendered README link", () => {
  assert.deepEqual(check(), []);
  for (const text of [
    "<!-- [Goals](ROADMAP.md) -->",
    "`[Goals](ROADMAP.md)`",
    "![Goals](ROADMAP.md)",
    "[](ROADMAP.md)",
    "[Elsewhere](https://example.org/ROADMAP.md)",
  ])
    assert.match(
      check({ "README.md": text }).join("\n"),
      /README.md.*ROADMAP.md/,
    );
  assert.match(check({ "ROADMAP.md": "" }).join("\n"), /ROADMAP.md/);
});

test("PRs need an absolute link to the docs workflow in the repository", () => {
  const template = ".github/pull_request_template.md";
  assert.match(check({ [template]: docs["AGENTS.md"] }).join("\n"), /absolute/);
  assert.match(
    check({ [template]: "[Guide](https://example.org/)" }).join("\n"),
    /keeping-docs-current/,
  );
});

test("renaming a section breaks the agent and PR links even if the file survives", () => {
  const errors = check({
    "CONTRIBUTING.md": "## Writing docs\n\n[Goals](ROADMAP.md)",
  });
  assert.equal(errors.length, 2);
  for (const page of ["AGENTS.md", ".github/pull_request_template.md"])
    assert.ok(
      errors.some(
        (error) =>
          error.includes(page) && error.includes("#keeping-docs-current"),
      ),
    );
});

test("bun run checks file paths separately from package scripts", () => {
  const commands = [
    "`bun run scripts/docs-api.ts`",
    "`bun run ./scripts/docs-api.ts`",
    "`bun run scripts/missing.ts`",
    "`bun run removed`",
  ];
  assert.deepEqual(check({ "SETUP.md": commands.join("\n\n") }), [
    "SETUP.md:5 missing command file: scripts/missing.ts",
    "SETUP.md:7 unknown script: bun run removed",
  ]);
});

test("check local files, directories, duplicate headings and commands without executing examples", () => {
  const example = [
    "## Try `Lux`",
    "## Try Lux",
    "[Again](#try-lux-1)",
    "[Page](<app/(public)/page.tsx>) [Router](app/) [Other](https://example.org/) [Encoded](app/%28public%29/)",
    "```sh",
    "bun run lux && node scripts/docs-api.ts",
    "```",
    "```md",
    "[Example](missing.md)",
    "```",
  ].join("\n\n");
  assert.deepEqual(check({ "SETUP.md": example }), []);
  for (const [before, after] of [
    ["page.tsx", "Page.tsx"],
    ["try-lux-1", "try-lux-2"],
    ["bun run lux", "bun run removed"],
    ["scripts/docs-api.ts", "scripts/missing.ts"],
  ] as const) {
    const errors = check({ "SETUP.md": example.replace(before, after) });
    assert.equal(errors.length, 1, errors.join("\n"));
    assert.ok(errors[0]?.includes(after));
  }
});
