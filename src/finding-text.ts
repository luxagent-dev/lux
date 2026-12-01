export type FindingTextPart = {
  kind: "text" | "code" | "link";
  value: string;
};

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/g;
// Sentence punctuation after a URL belongs to the sentence, not the address.
const URL_TRAILING = /[.,;:!?)\]}]+$/;
// A dotted name chain, optionally called: automatic_tax, a.b_c, x.create().
// It must stand alone, not continue a word, path, email or URL.
const IDENTIFIER =
  /(?<![\w./@$-])[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\(\))?(?![\w/@])/g;
// Only names that read as code: snake_case somewhere in the chain, or a call.
// Plain words, product names, domains and file names stay prose.
const looksLikeCode = (name: string) =>
  name.endsWith("()") || /[A-Za-z0-9]_[A-Za-z0-9]/.test(name);

function identifiers(text: string): FindingTextPart[] {
  const parts: FindingTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(IDENTIFIER)) {
    if (!looksLikeCode(match[0])) continue;
    parts.push({ kind: "text", value: text.slice(last, match.index) });
    parts.push({ kind: "code", value: match[0] });
    last = match.index + match[0].length;
  }
  parts.push({ kind: "text", value: text.slice(last) });
  return parts;
}

function links(text: string): FindingTextPart[] {
  const parts: FindingTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const address = match[0].replace(URL_TRAILING, "");
    parts.push(...identifiers(text.slice(last, match.index)));
    parts.push({ kind: "link", value: address });
    last = match.index + address.length;
  }
  parts.push(...identifiers(text.slice(last)));
  return parts;
}

// Splits agent-written text into prose, code and links. Backticked spans are
// code as written; bare identifiers are code only when they clearly are.
export function findingTextParts(text: string): FindingTextPart[] {
  return text
    .split(/(`[^`\n]+`)/)
    .flatMap((part, index): FindingTextPart[] =>
      index % 2 ? [{ kind: "code", value: part.slice(1, -1) }] : links(part),
    )
    .filter((part) => part.value);
}
