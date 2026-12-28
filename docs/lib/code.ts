/** The names of code, for the bar above it. */
export const LANGUAGES: Record<string, string> = {
  bash: "Terminal",
  json: "JSON",
  js: "JavaScript",
  ts: "TypeScript",
  python: "Python",
  yaml: "YAML",
  text: "Message for your agent",
};

type Kind = "word" | "string" | "number" | "comment" | "";
export type Piece = { text: string; kind: Kind };

const STRING = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/;
const NUMBER = /(?<![\w.$#/-])\d[\d_.]*(?![\w.-])/;
const rules: Record<string, Partial<Record<Exclude<Kind, "">, RegExp>>> = {
  bash: {
    comment: /(?<=^|\s)#.*/,
    string: STRING,
    word: /(?<=^|\n)[ \t]*[a-z][\w-]*(?=\s)|(?<=\s)--?[A-Za-z][\w-]*/,
  },
  json: {
    word: /"(?:\\.|[^"\\])*"(?=\s*:)|\b(?:true|false|null)\b/,
    string: /"(?:\\.|[^"\\])*"/,
    number: NUMBER,
  },
  ts: {
    comment: /\/\/.*/,
    string: STRING,
    word: /\b(?:import|from|export|const|let|await|async|new|return|function|if|else|throw|typeof|true|false|null)\b/,
    number: NUMBER,
  },
  python: {
    comment: /#.*/,
    string: STRING,
    word: /\b(?:import|from|as|with|def|return|if|else|for|in|print|True|False|None)\b/,
    number: NUMBER,
  },
  yaml: { comment: /#.*/, word: /[\w-]+(?=:)/ },
};
rules.js = rules.ts!;

/** Code as lines of colored pieces. */
export function colored(text: string, language: string): Piece[][] {
  const rule = Object.entries(rules[language] ?? {}) as [Kind, RegExp][];
  const pieces: Piece[] = [];
  if (!rule.length) pieces.push({ text, kind: "" });
  else {
    const all = new RegExp(
      rule.map(([kind, { source }]) => `(?<${kind}>${source})`).join("|"),
      "g",
    );
    let last = 0;
    for (const match of text.matchAll(all)) {
      if (match.index > last)
        pieces.push({ text: text.slice(last, match.index), kind: "" });
      const kind = rule.find(([name]) => match.groups![name] !== undefined)![0];
      pieces.push({ text: match[0], kind });
      last = match.index + match[0].length;
    }
    pieces.push({ text: text.slice(last), kind: "" });
  }
  const lines: Piece[][] = [[]];
  for (const { text: part, kind } of pieces)
    part.split("\n").forEach((line, index) => {
      if (index) lines.push([]);
      if (line) lines.at(-1)!.push({ text: line, kind });
    });
  return lines;
}

/** "3-4,7" as line numbers. */
export const numbersOf = (ranges = "") =>
  new Set(
    ranges
      .split(",")
      .filter(Boolean)
      .flatMap((range) => {
        const [from = 0, to = from] = range.split("-").map(Number);
        return Array.from({ length: to - from + 1 }, (_, i) => from + i);
      }),
  );
