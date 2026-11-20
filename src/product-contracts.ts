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
function resolveLocalSource(
  doc: JsonObject,
  value: unknown,
  label: string,
  location: string,
): { value: JsonObject; location: string } {
  let current = object(value);
  for (let depth = 0; depth < 8; depth++) {
    ensure(current, `Invalid ${label}.`);
    if (!current.$ref) return { value: current, location };
    const ref = string(current.$ref);
    ensure(ref.startsWith("#/"), `Use a local reference for ${label}.`);
    location = ref.slice(1);
    let target: unknown = doc;
    for (const raw of ref.slice(2).split("/")) {
      const part = raw.replaceAll("~1", "/").replaceAll("~0", "~");
      target = object(target)?.[part];
    }
    current = object(target);
  }
  throw new Error(`Reference chain is too long for ${label}.`);
}
function resolveLocal(
  doc: JsonObject,
  value: unknown,
  label: string,
): JsonObject {
  return resolveLocalSource(doc, value, label, "").value;
}

function schemaBundle(
  doc: JsonObject,
  value: unknown,
  label: string,
  version: "3.0" | "3.1",
): unknown {
  const references = new Map<string, string>();
  const definitions: JsonObject = {};
  const active = new WeakSet<object>();
  const schemaMaps = new Set([
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependentSchemas",
    "dependencies",
  ]);
  const schemaLists = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
  const schemaFields = new Set([
    "items",
    "additionalItems",
    "additionalProperties",
    "unevaluatedItems",
    "unevaluatedProperties",
    "contains",
    "propertyNames",
    "not",
    "if",
    "then",
    "else",
    "contentSchema",
  ]);
  const resolve = (ref: string): unknown => {
    if (!ref.startsWith("#/")) return undefined;
    let target: unknown = doc;
    for (const raw of ref.slice(2).split("/"))
      target =
        object(target)?.[raw.replaceAll("~1", "/").replaceAll("~0", "~")];
    return typeof target === "boolean" || object(target) ? target : undefined;
  };
  const copy = (schema: unknown): unknown => {
    const entry = object(schema);
    if (!entry) return schema;
    ensure(!active.has(entry), `Cyclic YAML schema for ${label}.`);
    active.add(entry);
    const result: JsonObject = {};
    const fields: [string, unknown][] =
      version === "3.0" && entry.$ref
        ? [["$ref", entry.$ref]]
        : Object.entries(entry);
    for (const [key, child] of fields) {
      if (key !== "$ref") {
        if (
          key === "$schema" &&
          child === "https://spec.openapis.org/oas/3.1/dialect/base"
        )
          continue;
        if (key === "required" && Array.isArray(child)) {
          const properties = object(entry.properties);
          result.required = child.filter(
            (name) => object(properties?.[String(name)])?.writeOnly !== true,
          );
          continue;
        }
        if (
          version === "3.0" &&
          ["exclusiveMinimum", "exclusiveMaximum"].includes(key) &&
          typeof child === "boolean"
        )
          continue;
        const fields = object(child);
        if (schemaMaps.has(key) && fields)
          result[key] = Object.fromEntries(
            Object.entries(fields).map(([name, nested]) => [
              name,
              typeof nested === "boolean" || object(nested)
                ? copy(nested)
                : nested,
            ]),
          );
        else if (schemaLists.has(key) && Array.isArray(child))
          result[key] = child.map(copy);
        else if (schemaFields.has(key))
          result[key] = Array.isArray(child) ? child.map(copy) : copy(child);
        else result[key] = child;
        continue;
      }
      const ref = string(child);
      const target = resolve(ref);
      if (target === undefined) {
        result.$ref = ref;
        continue;
      }
      let name = references.get(ref);
      if (!name) {
        name = `ref${references.size}`;
        references.set(ref, name);
        definitions[name] = true;
        definitions[name] = copy(target);
      }
      result.$ref = `#/$defs/${name}`;
    }
    if (version === "3.0")
      for (const bound of ["Minimum", "Maximum"] as const) {
        const exclusive = `exclusive${bound}`;
        const inclusive = bound.toLowerCase();
        if (entry[exclusive] === true && typeof entry[inclusive] === "number") {
          result[exclusive] = entry[inclusive];
          delete result[inclusive];
        }
      }
    active.delete(entry);
    return result;
  };
  const schema = copy(value);
  return Object.keys(definitions).length
    ? { allOf: [schema], $defs: definitions }
    : schema;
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
  let importedSize = 0;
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
      const documentedStatuses = Object.keys(responses).filter(
        (code) => !code.startsWith("x-"),
      );
      for (const [code, responseValue] of Object.entries(responses)) {
        if (code.startsWith("x-")) continue;
        ensure(
          /^[1-5]\d\d$|^[1-5]XX$|^default$/.test(code),
          `Invalid response code ${code} for ${method} ${route}.`,
        );
        const sourceLocation = `/paths/${pointer(route)}/${method.toLowerCase()}/responses/${pointer(code)}`;
        const resolvedResponse = resolveLocalSource(
          doc,
          responseValue,
          `${method} ${route} response ${code}`,
          sourceLocation,
        );
        const response = resolvedResponse.value;
        const description = string(response.description);
        ensure(
          description,
          `${method} ${route} response ${code} needs a description.`,
        );
        const success = /^2\d\d$|^2XX$/.test(code);
        const content = object(response.content);
        const media = Object.entries(content ?? {});
        ensure(
          media.length <= 20,
          `${method} ${route} response ${code} has too many media types.`,
        );
        const contentSchemas = media.map(([mediaType, rawMedia]) => {
          ensure(
            /^[^\s/]+\/[^\s/]+$/.test(mediaType) ||
              /^[^\s/]+\/\*$/.test(mediaType) ||
              mediaType === "*/*",
            `Invalid media type ${mediaType} for ${method} ${route}.`,
          );
          const resolvedMedia = resolveLocalSource(
            doc,
            rawMedia,
            `${method} ${route} ${mediaType}`,
            `${resolvedResponse.location}/content/${pointer(mediaType)}`,
          );
          const value = resolvedMedia.value;
          return {
            mediaType,
            location: resolvedMedia.location,
            ...(value.schema === undefined
              ? {}
              : {
                  schema: schemaBundle(
                    doc,
                    value.schema,
                    `${method} ${route} response ${code}`,
                    string(doc.openapi).startsWith("3.0.") ? "3.0" : "3.1",
                  ),
                }),
          };
        });
        const item: ContractExpectation = {
          method,
          path,
          goal: success ? goal : `${goal} — ${description}`,
          expected: success
            ? `A successful request returns HTTP ${code}: ${description}`
            : code === "default"
              ? `When the default response applies: ${description}`
              : `When the documented case applies, HTTP ${code}: ${description}`,
          response: {
            status: code,
            location: resolvedResponse.location,
            documentedStatuses,
            schemaVersion: string(doc.openapi).startsWith("3.0.")
              ? "3.0"
              : "3.1",
            ...(string(doc.jsonSchemaDialect)
              ? { schemaDialect: string(doc.jsonSchemaDialect) }
              : {}),
            content: contentSchemas,
          },
          source: {
            kind: "openapi",
            name: name.trim(),
            location: sourceLocation,
            excerpt: `${method} ${route}\n${goal}\n${code === "default" ? "Default response" : `HTTP ${code}`}: ${description}`,
          },
        };
        importedSize += JSON.stringify(item).length;
        ensure(
          importedSize <= 8_000_000,
          "The imported response contracts are too large. Use a smaller OpenAPI file.",
        );
        expectations.push(item);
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
