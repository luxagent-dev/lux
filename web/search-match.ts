/** The text in pieces; every second one matched the search. */
export function matchParts(text: string, query: string): string[] {
  if (!query) return [text];
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.split(new RegExp(`(${escaped})`, "iu"));
}

export const matches = (text: string | undefined, query: string) =>
  !!text && matchParts(text, query).length > 1;

const AROUND = 32;

/** The words around the first match, for text too long to show whole. */
export function matchSnippet(text: string, query: string) {
  const flat = text.replace(/\s+/g, " ").trim();
  const [before, hit, ...rest] = matchParts(flat, query);
  if (hit === undefined) return undefined;
  const after = rest.join("");
  const start =
    before!.length > AROUND
      ? `…${before!.slice(-AROUND).replace(/^\S*\s/, "")}`
      : before;
  const end =
    after.length > AROUND * 2
      ? `${after.slice(0, AROUND * 2).replace(/\s\S*$/, "")}…`
      : after;
  return `${start}${hit}${end}`;
}
