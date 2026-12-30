import * as z from "zod";
import { ensure, redact } from "./domain.ts";
import type { CodeExcerpt, Run } from "./domain.ts";
import { readSourceFile } from "./github-source.ts";
import { codeUrl } from "./repository-address.ts";

const MAX_LINES = 40;
const MAX_LINE_CHARACTERS = 300;
// Fewer characters, such as a closing brace, are in every file.
const MIN_QUOTE_CHARACTERS = 10;

// What the agent says it read. Lux reads the same place itself.
export const quotedCodeSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(300)
      .describe("The file's path from the root of the repository."),
    line: z
      .number()
      .int()
      .min(1)
      .describe("The line number of the first quoted line."),
    text: z
      .string()
      .min(1)
      .max(4000)
      .describe(
        `Whole lines copied exactly from the file, without line numbers. At most ${MAX_LINES} lines.`,
      ),
  })
  .strict();
export type QuotedCode = z.infer<typeof quotedCodeSchema>;

// The report was redacted before this, so compare it with redacted lines. This
// takes longer than finding a quote, so do it once for each file.
export const quotableLines = (file: string) => redact(file.split(/\r?\n/));

// Finds the quoted lines, nearest to where the agent saw them. Agents often
// miscount lines and drop indentation, so neither has to match.
export function findQuote(lines: string[], quote: QuotedCode) {
  const wanted = redact(quote.text.split(/\r?\n/)).map((line) => line.trim());
  while (wanted.length && !wanted[0]) wanted.shift();
  while (wanted.length && !wanted.at(-1)) wanted.pop();
  ensure(
    wanted.join("").length >= MIN_QUOTE_CHARACTERS &&
      wanted.length <= MAX_LINES,
    `Quote between ${MIN_QUOTE_CHARACTERS} characters and ${MAX_LINES} lines of code.`,
  );
  let found: number | undefined;
  for (let start = 0; start + wanted.length <= lines.length; start++)
    if (
      wanted.every((line, index) => lines[start + index]!.trim() === line) &&
      (found === undefined ||
        Math.abs(start + 1 - quote.line) < Math.abs(found + 1 - quote.line))
    )
      found = start;
  if (found === undefined) return undefined;
  return {
    startLine: found + 1,
    endLine: found + wanted.length,
    text: lines
      .slice(found, found + wanted.length)
      .map((line) =>
        line.length > MAX_LINE_CHARACTERS
          ? `${line.slice(0, MAX_LINE_CHARACTERS)}…`
          : line,
      )
      .join("\n"),
  };
}

/** Reads quoted code from the investigated commit, and refuses what isn't there. */
export function codeReader(
  { repository, commit }: NonNullable<Run["investigation"]>,
  // A private repository's files are already here.
  readFile: (
    path: string,
  ) => string | undefined | Promise<string | undefined> = (path) =>
    readSourceFile(repository, commit, path),
) {
  const files = new Map<string, Promise<string[] | undefined>>();
  const readLines = async (path: string) => {
    const file = await readFile(path);
    return file === undefined ? undefined : quotableLines(file);
  };
  return async (quotes: QuotedCode[]) => {
    const excerpts: (CodeExcerpt & { text: string })[] = [];
    for (const quote of quotes) {
      const path = quote.path.replace(/^\.?\//, "");
      ensure(
        !path.split("/").some((part) => !part || part === "." || part === ".."),
        "The path of the quoted code is not a file in the repository.",
      );
      if (!files.has(path)) files.set(path, readLines(path));
      const lines = await files.get(path);
      const place = lines && findQuote(lines, quote);
      ensure(
        place,
        `The quoted code is not in ${path} at commit ${commit.slice(0, 7)}.`,
      );
      const url = codeUrl(repository, commit, path, place);
      if (!excerpts.some((excerpt) => excerpt.url === url))
        excerpts.push({ path, ...place, url });
    }
    return excerpts;
  };
}
