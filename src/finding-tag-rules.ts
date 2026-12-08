// Tags are short team labels. Two spellings that differ only by case are the
// same tag; the first spelling wins so a team's chosen casing is kept. This
// module has no schema library, so the browser can load it on first paint.
export const MAX_FINDING_TAGS = 20;
export const MAX_FINDING_TAG_LENGTH = 40;

// The trimmed tag, or undefined when it is empty or too long.
export function findingTag(value: string) {
  const tag = value.trim();
  return tag && tag.length <= MAX_FINDING_TAG_LENGTH ? tag : undefined;
}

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
