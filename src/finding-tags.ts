import * as z from "zod";
import {
  MAX_FINDING_TAGS,
  MAX_FINDING_TAG_LENGTH,
  normalizeFindingTags,
} from "./finding-tag-values.ts";
export {
  MAX_FINDING_TAGS,
  normalizeFindingTags,
  sameFindingTags,
  hasFindingTag,
} from "./finding-tag-values.ts";

// Tags are short team labels. Two spellings that differ only by case are the
// same tag; the first spelling wins so a team's chosen casing is kept.
export const findingTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_FINDING_TAG_LENGTH);

export const findingTagsSchema = z
  .array(findingTagSchema)
  .max(MAX_FINDING_TAGS, `Use at most ${MAX_FINDING_TAGS} tags.`)
  .transform(normalizeFindingTags);
