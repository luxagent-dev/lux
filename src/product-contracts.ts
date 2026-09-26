import { parseDocument } from "yaml";
import type { ContractExpectation } from "./domain.ts";
import { HTTP_METHODS, ruleSchema } from "./scope.ts";

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export type ImportedContract = {
  expectations: ContractExpectation[];
  rules: ReturnType<typeof ruleSchema.parse>[];
};
type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
const string = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";
const pointer = (part: string) =>
  part.replaceAll("~", "~0").replaceAll("/", "~1");

function result(expectations: ContractExpectation[]): ImportedContract {
  ensure(expectations.length > 0, "No checkable expectations were found.");
  ensure(
    expectations.length <= 1000,
    "The contract can contain at most 1000 goals.",
  );
  expectations.forEach((item) => {
    ensure(
      item.goal.length <= 500 &&
        item.expected.length <= 2000 &&
        item.source.excerpt.length <= 4000,
      "A contract goal is too long.",
    );
  });
  const scoped = new Map<string, ReturnType<typeof ruleSchema.parse>>();
  expectations.forEach((item) =>
    scoped.set(
      `${item.method} ${item.path}`,
      ruleSchema.parse({ path: item.path, methods: [item.method] }),
    ),
  );
  const rules = [...scoped.values()];
  return { expectations, rules };
}

function serverPath(value: unknown): string {
  if (value === undefined) return "";
  const servers = Array.isArray(value) ? value : null;
  ensure(
    servers && servers.length > 0,
    "OpenAPI servers must be a nonempty list.",
  );
  const url = string(object(servers[0])?.url);
  ensure(
    url && !/[{}?#]/.test(url),
    "Use a fixed OpenAPI server URL without variables or a query.",
  );
  const parsed = new URL(url, "https://lux-contract.invalid");
  ensure(
    ["http:", "https:"].includes(parsed.protocol),
    "OpenAPI server must use HTTP or HTTPS.",
  );
  return parsed.pathname.replace(/\/$/, "");
}
function resolveLocal(
  doc: JsonObject,
  value: unknown,
  label: string,
): JsonObject {
  let current = object(value);
  for (let depth = 0; depth < 8; depth++) {
    ensure(current, `Invalid ${label}.`);
    if (!current.$ref) return current;
    const ref = string(current.$ref);
    ensure(ref.startsWith("#/"), `Use a local reference for ${label}.`);
    let target: unknown = doc;
    for (const raw of ref.slice(2).split("/")) {
      const part = raw.replaceAll("~1", "/").replaceAll("~0", "~");
      target = object(target)?.[part];
    }
    current = object(target);
  }
  throw new Error(`Reference chain is too long for ${label}.`);
}

export function importOpenApi(text: string, name: string): ImportedContract {
  ensure(text.length <= 1_000_000, "The OpenAPI file must be at most 1 MB.");
  ensure(
    name.trim().length > 0 && name.length <= 200,
    "Give the source file a short name.",
  );
  const parsed = parseDocument(text, { uniqueKeys: true });
  ensure(
    !parsed.errors.length,
    `Invalid OpenAPI file: ${parsed.errors[0]?.message}`,
  );
  const doc = object(parsed.toJS({ maxAliasCount: 100 }));
  ensure(doc, "Use an OpenAPI 3.x file.");
  ensure(
    /^3\.[0-9]+\.[0-9]+$/.test(string(doc.openapi)),
    "Use an OpenAPI 3.x file.",
  );
  const paths = object(doc.paths);
  ensure(paths, "OpenAPI paths are required.");
  const rootServer = serverPath(doc.servers);
  const expectations: ContractExpectation[] = [];
  for (const [route, rawPath] of Object.entries(paths)) {
    ensure(
      route.startsWith("/") && !/[?#%]/.test(route),
      `Invalid OpenAPI path: ${route}`,
    );
    const pathItem = resolveLocal(doc, rawPath, `OpenAPI path ${route}`);
    ensure(
      !pathItem.trace,
      `TRACE ${route} is not supported by Lux scope rules.`,
    );
    for (const method of HTTP_METHODS) {
      const operation = object(pathItem[method.toLowerCase()]);
      if (!operation) continue;
      const responses = object(operation.responses);
      ensure(
        responses &&
          Object.keys(responses).some((code) => !code.startsWith("x-")),
        `${method} ${route} needs documented responses.`,
      );
      const base =
        operation.servers !== undefined
          ? serverPath(operation.servers)
          : pathItem.servers !== undefined
            ? serverPath(pathItem.servers)
            : rootServer;
      const path = `${base}${route}`.replace(/\/+/g, "/");
      ruleSchema.parse({ path, methods: [method] });
      const goal =
        string(operation.summary) ||
        string(operation.description) ||
        `${method} ${path}`;
      for (const [code, responseValue] of Object.entries(responses)) {
        if (code.startsWith("x-")) continue;
        ensure(
          /^[1-5]\d\d$|^[1-5]XX$|^default$/.test(code),
          `Invalid response code ${code} for ${method} ${route}.`,
        );
        const response = resolveLocal(
          doc,
          responseValue,
          `${method} ${route} response ${code}`,
        );
        const description = string(response.description);
        ensure(
          description,
          `${method} ${route} response ${code} needs a description.`,
        );
        const success = /^2\d\d$|^2XX$/.test(code);
        expectations.push({
          method,
          path,
          goal: success ? goal : `${goal} — ${description}`,
          expected: success
            ? `A successful request returns HTTP ${code}: ${description}`
            : code === "default"
              ? `When the default response applies: ${description}`
              : `When the documented case applies, HTTP ${code}: ${description}`,
          source: {
            kind: "openapi",
            name: name.trim(),
            location: `/paths/${pointer(route)}/${method.toLowerCase()}/responses/${pointer(code)}`,
            excerpt: `${method} ${route}\n${goal}\n${code === "default" ? "Default response" : `HTTP ${code}`}: ${description}`,
          },
        });
      }
    }
  }
  return result(expectations);
}

export function importWorkflow(text: string, name: string): ImportedContract {
  ensure(text.length <= 100_000, "The workflow must be at most 100 KB.");
  ensure(
    name.trim().length > 0 && name.length <= 200,
    "Give the workflow a short source name.",
  );
  const expectations: ContractExpectation[] = [];
  const lines = text.split(/\r?\n/);
  let block: {
    scope?: string;
    goal?: string;
    expected?: string;
    start: number;
  } = { start: 1 };
  const flush = (end: number) => {
    if (!block.scope && !block.goal && !block.expected) return;
    ensure(block.scope, `Scope is required near line ${block.start}.`);
    ensure(block.goal, `Goal is required near line ${block.start}.`);
    ensure(block.expected, `Expected is required near line ${block.start}.`);
    const match = block.scope.match(
      /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s+(\/\S*)$/i,
    );
    ensure(match, `Use Scope: METHOD /path near line ${block.start}.`);
    const method = match[1]!.toUpperCase() as ContractExpectation["method"];
    const path = match[2]!;
    ruleSchema.parse({ path, methods: [method] });
    expectations.push({
      method,
      path,
      goal: block.goal,
      expected: block.expected,
      source: {
        kind: "workflow",
        name: name.trim(),
        location: `lines ${block.start}-${end}`,
        excerpt: `Goal: ${block.goal}\nExpected: ${block.expected}`,
      },
    });
  };
  lines.forEach((line, index) => {
    if (!line.trim()) {
      flush(index);
      block = { start: index + 2 };
      return;
    }
    const match = line.match(/^(Scope|Goal|Expected):\s*(.+)$/i);
    ensure(match, `Use Scope, Goal, or Expected near line ${index + 1}.`);
    const key = match[1]!.toLowerCase() as "scope" | "goal" | "expected";
    ensure(!block[key], `Repeated ${key} near line ${index + 1}.`);
    block[key] = match[2]!.trim();
  });
  flush(lines.length);
  return result(expectations);
}
