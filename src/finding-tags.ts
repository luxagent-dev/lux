import * as z from "zod";

// Tags are short team labels. Two spellings that differ only by case are the
// same tag; the first spelling wins so a team's chosen casing is kept.
export const MAX_FINDING_TAGS = 20;
export const findingTagSchema = z.string().trim().min(1).max(40);

export function normalizeFindingTags(tags: readonly string[]) {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result;
}

export const findingTagsSchema = z
  .array(findingTagSchema)
  .max(MAX_FINDING_TAGS, `Use at most ${MAX_FINDING_TAGS} tags.`)
  .transform(normalizeFindingTags);

export function sameFindingTags(
  a: readonly string[] = [],
  b: readonly string[] = [],
) {
  const left = new Set(a.map((tag) => tag.toLowerCase()));
  const right = new Set(b.map((tag) => tag.toLowerCase()));
  return left.size === right.size && [...left].every((tag) => right.has(tag));
}

export function hasFindingTag(tags: readonly string[] = [], tag: string) {
  const key = tag.trim().toLowerCase();
  return tags.some((value) => value.toLowerCase() === key);
}
