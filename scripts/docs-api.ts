// Writes docs/api.json, an OpenAPI description of each operation the docs show.
// The fields, limits, permissions and roles come from the code that serves the
// API, so a page can't say something else. test/docs-site.test.ts fails when
// the file is old.
//
//   node scripts/docs-api.ts && bun fmt docs/api.json
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as z from "zod";
import { customerGuide } from "../src/customer-guide.ts";
import { accessLevels, scopes } from "../src/customer-permissions.ts";
import {
  customerInputSchemas,
  customerQuerySchemas,
} from "../src/customer-inputs.ts";
import { workspaceAccess } from "../src/workspace-access.ts";
import { workspacePermission } from "../src/workspace-permissions.ts";
import { workspaceRoleLabels } from "../src/workspace-roles.ts";

const content = join(import.meta.dirname, "../docs/content");
export const API_FILE = join(import.meta.dirname, "../docs/api.json");

export function docsPages() {
  return readdirSync(content, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".mdx"))
    .sort()
    .map((file) => ({
      file,
      href: `/${file.replace(/\.mdx$/, "").replace(/(^|\/)index$/, "")}`,
      text: readFileSync(join(content, file), "utf8"),
    }));
}

type JsonSchema = { properties?: Record<string, object>; required?: string[] };
function jsonSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io: "input" });
  return rest as JsonSchema;
}

function operation(id: string) {
  const [method = "", path = ""] = id.split(" ");
  const known = customerGuide.operations.find(
    (item) => item[0] === method && item[1] === path,
  );
  if (!known || path.startsWith("/operator"))
    throw new Error(`The docs show ${id}, which is not a public operation.`);
  const access = workspaceAccess(method, path);
  const companyPermission = workspacePermission(method, path, "admin");
  const companyToken =
    access !== "person" && companyPermission !== known[2]
      ? accessLevels(scopes).find((level) =>
          level.scopes.includes(companyPermission),
        )
      : undefined;
  const query = customerQuerySchemas[id];
  const fields = query ? jsonSchema(query) : {};
  const body = customerInputSchemas[id];
  return {
    "x-permission": known[2],
    ...(companyToken && {
      "x-company-permission": companyPermission,
      "x-company-token": companyToken.label,
    }),
    "x-roles":
      access === "person"
        ? []
        : access.roles.map((role) => workspaceRoleLabels[role]),
    parameters: [
      ...[...path.matchAll(/\{(\w+)\}/g)].map((match) => ({
        name: match[1],
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      })),
      ...Object.entries(fields.properties ?? {}).map(([name, schema]) => ({
        name,
        in: "query",
        required: fields.required?.includes(name) ?? false,
        schema,
      })),
    ],
    ...(body
      ? {
          requestBody: {
            content: { "application/json": { schema: jsonSchema(body) } },
          },
        }
      : {}),
  };
}

export function docsApi() {
  const ids = docsPages().flatMap(({ text }) =>
    [...text.matchAll(/<Operation\s+id="([^"]+)"/g)].map((match) => match[1]!),
  );
  const paths: Record<string, Record<string, object>> = {};
  for (const id of ids) {
    const [method = "", path = ""] = id.split(" ");
    paths[path] ??= {};
    if (paths[path][method.toLowerCase()])
      throw new Error(`The docs show ${id} twice.`);
    paths[path][method.toLowerCase()] = operation(id);
  }
  return `${JSON.stringify(
    {
      openapi: "3.1.0",
      info: { title: "Lux API", version: String(customerGuide.version) },
      servers: [{ url: `https://luxagent.dev${customerGuide.basePath}` }],
      paths,
    },
    null,
    2,
  )}\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  writeFileSync(API_FILE, docsApi());
