import { stripVTControlCharacters } from "node:util";
import { redactor, type Run } from "./domain.ts";
import { HOSTED_SERVER } from "./hosted-service.ts";
import {
  regressionPath,
  repairCheckNames,
  type RepairPayload,
  type RepairPlan,
} from "./repair-plan.ts";

// A hidden GitHub comment is public too. Keep requests, links, mentions,
// issue commands and credentials out of both copies of the prose.
function publicText(value: string) {
  const text = stripVTControlCharacters(value)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const link = /@|#\d|\bGH-\d|\w+:\/\/|www\.|\]\s*(?:\(|\[)|<|&#|\[redacted\]/i;
  const request =
    /\b(?:GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS)\s+\/|[?&]\w+=|\{\s*["']|\bcurl\s/i;
  const credential =
    /\bbearer\s+|\b(?:authorization|cookie|password|passwd|secret|api.?key|token)\s*[:=]|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]+|-----BEGIN /i;
  if (link.test(text) || request.test(text) || credential.test(text)) return "";
  return text;
}

// The same single line is the commit subject. Never allow a second trailer.
export function repairTitle(summary: string, fallback: string) {
  const clean = redactor();
  for (const value of [summary, fallback]) {
    const line = publicText(clean(value)).replace(/\.$/, "");
    if (
      !line ||
      /[\r\n]/.test(value) ||
      line.length > 70 ||
      line.split(" ").length > 12 ||
      /[`*|[\]\\#>]/.test(line)
    )
      continue;
    return line[0]!.toUpperCase() + line.slice(1);
  }
  return "Fix the reported behavior";
}

const escape = (value: string) =>
  value
    .replace(/[\\`*_[\]#|>~]/g, "\\$&")
    .replace(/^(\d{1,9})([.)])/, "$1\\$2")
    .replace(/^[-+]/, "\\$&");
const details = (name: string, content: string) =>
  content &&
  `<details>\n<summary>${name}</summary>\n\n${content}\n\n</details>`;

type Check = RepairPayload["checks"][number];

// Never quote an arbitrary log line, even inside a fence. Extract only
// diagnostic kinds and test totals, not assertion values or stack traces.
function diagnostic(check: Check) {
  const lines = stripVTControlCharacters(check.output).split(/\r?\n/);
  const messages = lines.flatMap((line) => {
    const value = line.trim();
    if (/^AssertionError\b/.test(value)) return ["AssertionError"];
    if (/^\d{1,7} (?:passed|failed|skipped|tests? passed)$/i.test(value))
      return [value];
    return [];
  });
  return [...new Set(messages)].slice(0, 4).join(", ");
}

// Only compare complete, matching sequences reported by the two regression
// checks. Neither a raw request nor a user-supplied diagram is Markdown.
function requests(checks: Check[]) {
  function read(name: string) {
    const output = checks.find((check) => check.name === name)?.output;
    const rows = [];
    for (const line of output?.split(/\r?\n/) ?? []) {
      if (!line.startsWith("HTTP ")) continue;
      const match =
        /^HTTP (GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS) ([1-5]\d\d)$/.exec(
          line,
        );
      if (!match || rows.length === 6) return;
      rows.push({ method: match[1], status: match[2] });
    }
    return rows;
  }
  const before = read("before");
  const after = read("after");
  if (!before || !after || before.length !== after.length) return;
  const differences = [];
  for (const [index, { method, status }] of after.entries()) {
    const original = before[index]!;
    if (method !== original.method) return;
    if (status !== original.status) {
      const position = after.length > 1 ? `Request ${index + 1} · ` : "";
      differences.push(
        `- ${position}\`${method}\` returned ${original.status} before the fix and ${status} after.`,
      );
    }
  }
  if (!differences.length) return;
  const diagram =
    after.length >= 3 && new Set(after.map((row) => row.method)).size > 1
      ? [
          "```mermaid",
          "sequenceDiagram",
          ...after.map(
            (row) =>
              `    Client->>Server: ${row.method}\n    Server-->>Client: ${row.status}`,
          ),
          "```",
        ].join("\n")
      : "";
  return { summary: differences.join("\n"), diagram };
}

export function repairBody(
  plan: RepairPlan,
  payload: RepairPayload,
  commit: string,
  execution: Run["execution"],
) {
  const clean = redactor();
  const summary = publicText(clean(payload.summary));
  const steps =
    plan.steps && plan.steps.length <= 6000
      ? publicText(clean(plan.steps))
      : "";
  const seen = new Set<string>();
  const prose = (value = "") => {
    const text = publicText(clean(value));
    const key = text.toLowerCase().replace(/[.!]$/, "");
    if (!key || seen.has(key)) return "";
    seen.add(key);
    return escape(text);
  };
  const description = prose(payload.description) || prose(summary);
  const media = (phase: "before" | "after") =>
    `https://raw.githubusercontent.com/${plan.repository}/${commit}/${payload.media[phase].path}`;
  const manifest = {
    commit,
    kind: payload.kind,
    before: media("before"),
    after: media("after"),
    ...(payload.focus ? { focus: payload.focus } : {}),
    summary,
    steps: steps ? [steps] : [],
  };
  const checks = [...new Set(repairCheckNames(plan.workspace))].flatMap(
    (name) => {
      const check = payload.checks.findLast((item) => item.name === name);
      return check ? [check] : [];
    },
  );
  const http = requests(checks);
  const results = [];
  const logs = [];
  for (const check of checks) {
    const label =
      check.name === "before"
        ? "Regression before fix"
        : check.name === "after"
          ? "Regression after fix"
          : `\`${check.name}\``;
    results.push(`| ${label} | ${check.code === 0 ? "Passed" : "Failed"} |`);
    const output = diagnostic(check);
    if (output) logs.push(`${label.replaceAll("`", "")}: ${output}`);
  }

  const files = new Set(payload.files.map((file) => file.path));
  const regression = files.delete(regressionPath);
  const complex = files.size > 1;
  const cause = prose(payload.rootCause);
  const groups: string[] = [];
  const paths = (items: Iterable<string>) =>
    [...items].map((path) => `\`${path}\``).join(", ");
  for (const group of payload.changes ?? []) {
    if (!group.paths.every((path) => files.has(path))) continue;
    const purpose = prose(group.purpose);
    if (!purpose) continue;
    for (const path of group.paths) files.delete(path);
    groups.push(`- ${paths(new Set(group.paths))} — ${purpose}`);
  }
  if (files.size) groups.push(`- Fix — ${paths(files)}`);
  if (regression) groups.push(`- Regression test — \`${regressionPath}\``);
  const note = prose(payload.reviewNote);
  const walkthrough = complex ? prose(payload.walkthrough) : "";
  const environment =
    execution === "openai_hosted"
      ? "Lux’s agent reported these results from a hosted sandbox. "
      : execution === "local_worker"
        ? "Lux ran these checks in an isolated workspace. "
        : "";
  return [
    description,
    http?.summary,
    "<!-- lux-comparison -->",
    payload.kind === "image"
      ? `| Before | After |\n| --- | --- |\n| ![Before](${manifest.before}) | ![After](${manifest.after}) |`
      : `[Before the fix](${manifest.before}) · [After the fix](${manifest.after})`,
    "<!-- /lux-comparison -->",
    cause && `## Root cause\n\n${cause}`,
    groups.length &&
      `## ${plan.pullNumber ? "Files in this revision" : "Files changed"}\n\n${groups.join("\n")}`,
    results.length &&
      `## Verification\n\n| Check | Result |\n| --- | --- |\n${results.join("\n")}\n\n${environment}Deployment remains unverified.`,
    note && `## Review note\n\n${note}`,
    "<!-- lux-details -->",
    details("How to reproduce", prose(steps)),
    details(
      "Test output",
      logs.length ? `\`\`\`text\n${logs.join("\n")}\n\`\`\`` : "",
    ),
    details(
      "Technical walkthrough",
      [
        walkthrough,
        http?.diagram && `Requests after the fix\n\n${http.diagram}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    ),
    `Found and fixed by [Lux](${HOSTED_SERVER})`,
    `<!--\n\`\`\`patch-review\n${JSON.stringify(manifest, null, 2).replaceAll(">", "\\u003e")}\n\`\`\`\n-->\n`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
