import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as formats from "ajv-formats";
import type { ErrorObject, ValidateFunction } from "ajv";
import { matches } from "./domain.ts";
import type { ContractExpectation, ResponseContractCheck } from "./domain.ts";

const legacy = new Ajv({ strict: false });
const current = new Ajv2020({ strict: false });
// SAFETY: CJS/ESM interop — ajv-formats default export is the addFormats function at runtime
const addFormats = formats.default as unknown as (ajv: Ajv | Ajv2020) => void;
addFormats(legacy);
addFormats(current);
const validators = { "3.0": legacy, "3.1": current };
const compiled = new Map<string, ValidateFunction | string>();
const statusMatches = (status: number, code: string) =>
  code === String(status) ||
  (code.endsWith("XX") && code[0] === String(status)[0]);
const mediaMatches = (actual: string, listed: string) =>
  listed === actual ||
  listed === "*/*" ||
  (listed.endsWith("/*") && actual.startsWith(listed.slice(0, -1)));

function schemaValidator(
  version: "3.0" | "3.1",
  schema: unknown,
): ValidateFunction | string {
  const key = JSON.stringify([version, schema]);
  const cached = compiled.get(key);
  if (cached) return cached;
  let result: ValidateFunction | string;
  try {
    result = validators[version].compile(schema as object | boolean);
  } catch {
    result = "The imported schema could not be compiled.";
  } finally {
    // The bounded map owns compiled validators. Ajv's identity cache otherwise
    // retains every schema even after the corresponding map entry is evicted.
    // The no-argument form preserves registered meta-schemas, including when
    // an invalid imported schema collides with one of their IDs.
    validators[version].removeSchema();
  }
  if (compiled.size >= 100) compiled.delete(compiled.keys().next().value!);
  compiled.set(key, result);
  return result;
}

function schemaMessage(error: ErrorObject): string {
  const path = error.instancePath || "/";
  return `Response ${path}: ${error.message || error.keyword}.`.slice(0, 250);
}

export function checkOpenApiResponse(
  expectations: ContractExpectation[] | undefined,
  origin: string | readonly string[],
  method: string,
  url: string,
  response: { status: number; headers: Record<string, string>; bytes: Buffer },
): ResponseContractCheck[] {
  if (!expectations?.length) return [];
  const target = new URL(url);
  const origins = typeof origin === "string" ? [origin] : origin;
  if (!origins.some((value) => target.origin === new URL(value).origin))
    return [];
  const groups = new Map<string, ContractExpectation[]>();
  for (const item of expectations) {
    if (
      item.source.kind !== "openapi" ||
      !item.response ||
      item.method !== method ||
      !matches(target.pathname, item.path)
    )
      continue;
    const key = `${item.source.name}\n${item.method}\n${item.path}`;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const checks: ResponseContractCheck[] = [];
  for (const cases of groups.values()) {
    const first = cases[0]!;
    const responsePath = first.source.location.slice(
      0,
      first.source.location.lastIndexOf("/"),
    );
    const issues: ResponseContractCheck["issues"] = [];
    const issue = (
      kind: ResponseContractCheck["issues"][number]["kind"],
      message: string,
      location = responsePath,
    ) => issues.push({ kind, message, location });
    const code = String(response.status);
    const documented = first.response!.documentedStatuses;
    const matchingCode =
      documented.find((listed) => listed === code) ??
      documented.find((listed) => statusMatches(response.status, listed)) ??
      documented.find((listed) => listed === "default");
    const selected = cases.find(
      (item) => item.response!.status === matchingCode,
    );
    if (!selected) {
      issue(
        matchingCode ? "not_checked" : "status",
        matchingCode
          ? `HTTP ${code} is documented but its response goal was not selected.`
          : `HTTP ${code} is not documented for this operation.`,
      );
    } else {
      const contract = selected.response!;
      const sourcePath = contract.location;
      if (!contract.content.length) {
        if (response.bytes.length)
          issue(
            "content_type",
            "The contract does not describe a response body.",
            sourcePath,
          );
      } else {
        const actual = (response.headers["content-type"] ?? "")
          .split(";", 1)[0]!
          .trim()
          .toLowerCase();
        const media = [...contract.content]
          .sort((a, b) => b.mediaType.length - a.mediaType.length)
          .find((item) => mediaMatches(actual, item.mediaType.toLowerCase()));
        if (!actual && !response.bytes.length) {
          issue(
            "not_checked",
            `HTTP ${code} has no response body or Content-Type to check.`,
            `${sourcePath}/content`,
          );
        } else if (!media) {
          issue(
            "content_type",
            actual
              ? `Content type ${actual} is not documented for HTTP ${code}.`
              : `HTTP ${code} has no Content-Type header.`,
            `${sourcePath}/content`,
          );
        } else if (media.schema !== undefined) {
          const schemaPath = `${media.location}/schema`;
          const json = /(?:^application\/json$|\+json$)/.test(actual);
          const plain = actual === "text/plain";
          if (
            contract.schemaDialect &&
            ![
              "https://spec.openapis.org/oas/3.1/dialect/base",
              "https://json-schema.org/draft/2020-12/schema",
            ].includes(contract.schemaDialect)
          ) {
            issue(
              "not_checked",
              "This JSON Schema dialect is not supported for response checks.",
              schemaPath,
            );
          } else if (!json && !plain) {
            issue(
              "not_checked",
              `Schema validation is not available for ${actual}.`,
              schemaPath,
            );
          } else {
            let value: unknown = response.bytes.toString("utf8");
            if (json) {
              try {
                value = JSON.parse((value as string).replace(/^\uFEFF/, ""));
              } catch {
                issue("schema", "The response is not valid JSON.", schemaPath);
              }
            }
            if (!issues.some((item) => item.kind === "schema")) {
              const validate = schemaValidator(
                contract.schemaVersion,
                media.schema,
              );
              if (typeof validate === "string")
                issue("not_checked", validate, schemaPath);
              else {
                let valid = validate(value);
                if (!valid && plain) {
                  try {
                    valid = validate(JSON.parse(value as string));
                  } catch {
                    /* Plain text can also be a string that is not JSON. */
                  }
                }
                if (!valid)
                  for (const error of (validate.errors ?? []).slice(0, 5))
                    issue("schema", schemaMessage(error), schemaPath);
              }
            }
          }
        }
      }
    }
    checks.push({
      result: issues.some((item) => item.kind !== "not_checked")
        ? "mismatch"
        : issues.length
          ? "partial"
          : "passed",
      source: {
        name: selected?.source.name ?? first.source.name,
        location: selected?.source.location ?? responsePath,
      },
      issues,
    });
  }
  return checks;
}
