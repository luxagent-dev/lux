import { asMarkdown } from "fumadocs-core/server";
import { Fragment } from "react";
import { readOperation, type Field } from "../lib/api.ts";
import { MONO } from "./look.ts";

const PLACES = {
  path: "in the path",
  query: "in the query",
  header: "in a header",
  body: "in the body",
};

/** Words with `code` in them. */
function Words({ text }: { text: string }) {
  return text.split("`").map((part, index) =>
    index % 2 ? (
      <code key={index} className={MONO}>
        {part}
      </code>
    ) : (
      <Fragment key={index}>{part}</Fragment>
    ),
  );
}

/**
 * One operation of the API. Its fields, their types and who may call it come
 * from the API's own code. The page explains each field, and the build fails
 * when a field has no explanation or no longer exists.
 */
export function Operation({
  id,
  idempotencyKey,
  explain = {},
  others = false,
}: {
  id: string;
  /** Whether this operation reads the Idempotency-Key header. */
  idempotencyKey?: "required" | "optional";
  explain?: Record<string, string>;
  /** Lists the fields without an explanation by name only. */
  others?: boolean;
}) {
  const { method, path, permission, roles, ...found } = readOperation(id);
  const shown = ({ name, place }: Field) =>
    !others || place === "path" || name in explain;
  const fields = found.fields.filter(shown);
  const rest = found.fields.filter((field) => !shown(field));
  const all: Field[] = [
    ...fields.filter(({ place }) => place === "path"),
    ...(idempotencyKey
      ? [
          {
            name: "Idempotency-Key",
            place: "header" as const,
            required: idempotencyKey === "required",
            type: "16 to 100 letters, digits, hyphens or underscores",
          },
        ]
      : []),
    ...fields.filter(({ place }) => place !== "path"),
  ];
  const words: Record<string, string> = {
    ...explain,
    ...(idempotencyKey
      ? {
          "Idempotency-Key":
            "Make a new one for each action. If the answer gets lost, send the same key and body again: Lux repeats its first answer and doesn’t act twice.",
        }
      : {}),
  };
  const names = all.map(({ name }) => name).sort();
  if (names.join() !== Object.keys(words).sort().join())
    throw new Error(
      `${id} has the fields ${names.join(", ")}. Explain each one.`,
    );
  const access = `Token permission: ${permission}.${roles.length ? ` Company roles: ${roles.length === 4 ? "all" : roles.join(", ")}.` : ""}`;

  if (asMarkdown())
    return (
      <>
        <p>
          <code>
            {method} /api/v1{path}
          </code>
        </p>
        <p>{access}</p>
        <ul>
          {all.map(({ name, type, place, required }) => (
            <li key={name}>
              {`\`${name}\` (${type}, ${PLACES[place]}${required ? ", required" : ""}): ${words[name]}`}
            </li>
          ))}
        </ul>
        {rest.length > 0 && (
          <p>{`It also takes ${rest.map(({ name }) => `\`${name}\``).join(", ")}.`}</p>
        )}
      </>
    );
  return (
    <>
      <p className="mt-4 flex gap-3 overflow-x-auto rounded-[0.625rem] border border-edge bg-card px-4 py-3 font-mono text-[max(0.875rem,12px)] leading-6 text-ink max-sm:flex-wrap max-sm:gap-x-3 max-sm:gap-y-0">
        <span className="text-sub">{method}</span>
        <span className="[overflow-wrap:anywhere]">/api/v1{path}</span>
      </p>
      <p className="mt-3 font-ui text-[max(0.875rem,12px)] leading-6 text-nav">
        {access}
      </p>
      <dl className="my-6 border-t border-line">
        {all.map(({ name, type, place, required }) => (
          <div key={name} className="border-b border-line py-4">
            <dt className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <code className="font-mono text-[max(0.9375rem,13px)] text-ink">
                {name}
              </code>
              <span className="font-ui text-[max(0.8125rem,12px)] text-nav">
                {type}
              </span>
              <span className="font-ui text-[max(0.8125rem,12px)] text-sub">
                {required ? "required, " : ""}
                {PLACES[place]}
              </span>
            </dt>
            <dd className="mt-1">
              <Words text={words[name]!} />
            </dd>
          </div>
        ))}
      </dl>
      {rest.length > 0 && (
        <p className="[overflow-wrap:anywhere]">
          <Words
            text={`It also takes ${rest.map(({ name }) => `\`${name}\``).join(", ")}.`}
          />
        </p>
      )}
    </>
  );
}
