import { asMarkdown } from "fumadocs-core/server";
import { Fragment, type ReactNode } from "react";
import { CopyButton } from "./copy.tsx";
import { ICON_BUTTON, MONO } from "./look.ts";
import { API, readOperation, type Field } from "../lib/api.ts";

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
  children,
}: {
  id: string;
  /** Whether this operation reads the Idempotency-Key header. */
  idempotencyKey?: "required" | "optional";
  explain?: Record<string, string>;
  /** Lists the fields without an explanation by name only. */
  others?: boolean;
  /** Samples of the request, above the fields. */
  children?: ReactNode;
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
  const facts = [
    ...(found.companyToken
      ? [
          `Personal token permission: ${permission}`,
          `Company workspaces need a ${found.companyToken} token`,
        ]
      : [`Token permission: ${permission}`]),
    ...(roles.length
      ? [`Company roles: ${roles.length === 4 ? "all" : roles.join(", ")}`]
      : []),
    ...(idempotencyKey ? ["Safe to retry with an Idempotency-Key"] : []),
  ];

  if (asMarkdown())
    return (
      <>
        <p>
          <code>
            {method} /api/v1{path}
          </code>
        </p>
        <p>{`${facts.join(". ")}.`}</p>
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
        {children}
      </>
    );
  return (
    <>
      <div className="mt-4 flex min-h-11 items-center gap-2.5 rounded-[1rem] bg-raised py-1 pl-2 pr-1.5 ring-1 ring-line">
        <span className="rounded-[0.5rem] bg-accent-soft px-[0.4375rem] py-0.5 font-mono text-[0.75rem] leading-[1.125rem] text-accent">
          {method}
        </span>
        <code className="min-w-0 flex-1 font-mono text-[0.8125rem] leading-5 text-ink [overflow-wrap:anywhere]">
          <span className="text-sub">{API.replace("https://", "")}</span>
          {path}
        </code>
        <CopyButton
          text={`${API}${path}`}
          label="Copy endpoint address"
          className={`no-print ${ICON_BUTTON}`}
        />
      </div>
      <ul className="mt-2.5 flex flex-wrap gap-x-2 gap-y-0.5 px-0.5 text-[0.8125rem] leading-5 text-nav">
        {facts.map((fact, at) => (
          <li key={fact} className="flex gap-2">
            {at > 0 && (
              <span aria-hidden="true" className="text-sub">
                •
              </span>
            )}
            {fact}
          </li>
        ))}
      </ul>
      {children}
      {all.length > 0 && (
        <dl className="my-6 border-t border-line">
          {all.map(({ name, type, place, required }) => (
            <div key={name} className="border-b border-line py-3.5">
              <dt className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <code className="font-mono text-[0.84375rem] text-ink">
                  {name}
                </code>
                <span className="font-mono text-[0.78125rem] text-nav">
                  {type}
                </span>
                <span className="text-[0.78125rem] text-sub">
                  {PLACES[place]}
                </span>
                {required && (
                  <span className="rounded-[0.4375rem] border border-edge px-1.5 text-[0.75rem] font-medium leading-[1.125rem] text-name">
                    Required
                  </span>
                )}
              </dt>
              <dd className="mt-1 text-[0.875rem] leading-[1.375rem]">
                <Words text={words[name]!} />
              </dd>
            </div>
          ))}
        </dl>
      )}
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
