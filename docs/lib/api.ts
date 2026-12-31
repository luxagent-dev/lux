import api from "../api.json" with { type: "json" };

/** Where the API is. */
export const API = api.servers[0]!.url;

// api.json comes from the code of the API. scripts/docs-api.ts writes it.
type Schema = {
  type?: string | string[];
  anyOf?: Schema[];
  items?: Schema;
  format?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  default?: unknown;
  properties?: Record<string, Schema>;
  required?: string[];
};
type Description = {
  "x-permission": string;
  "x-company-token"?: string;
  "x-roles": string[];
  parameters: { name: string; in: string; required: boolean; schema: Schema }[];
  requestBody?: { content: { "application/json": { schema: Schema } } };
};

export type Field = {
  name: string;
  place: "path" | "query" | "body" | "header";
  required: boolean;
  type: string;
};

function typeOf({
  type,
  anyOf,
  items,
  format,
  enum: values,
  minimum,
  maximum,
  maxLength,
}: Schema): string {
  if (anyOf) return anyOf.map(typeOf).join(" or ");
  if (Array.isArray(type)) return type.join(" or ");
  if (type === "array" && items) return `list of ${typeOf(items)}`;
  // A long list of names, such as the models, has an operation of its own.
  if (values && values.length > 10) return "string";
  if (values) return values.join(" | ");
  if (format === "uuid") return "UUID";
  if (format === "date-time") return "ISO time";
  if (type === "integer" && minimum !== undefined && maximum !== undefined)
    return maximum >= Number.MAX_SAFE_INTEGER
      ? `integer from ${minimum}`
      : `integer from ${minimum} to ${maximum}`;
  if (type === "string" && maxLength)
    return `string of at most ${maxLength.toLocaleString("en-US")} characters`;
  return type ?? "any";
}

export function readOperation(id: string) {
  const [method = "", path = ""] = id.split(" ");
  const paths = api.paths as unknown as Record<
    string,
    Record<string, Description>
  >;
  const found = paths[path]?.[method.toLowerCase()];
  if (!found) throw new Error(`Run node scripts/docs-api.ts to add ${id}.`);
  const body = found.requestBody?.content["application/json"].schema;
  const fields: Field[] = [
    ...found.parameters.map((item) => ({
      name: item.name,
      place: item.in as Field["place"],
      required: item.required,
      type: typeOf(item.schema),
    })),
    ...Object.entries(body?.properties ?? {}).map(([name, schema]) => ({
      name,
      place: "body" as const,
      required: body?.required?.includes(name) ?? false,
      type: typeOf(schema),
    })),
  ];
  return {
    method,
    path,
    permission: found["x-permission"],
    companyToken: found["x-company-token"],
    roles: found["x-roles"],
    fields,
  };
}
