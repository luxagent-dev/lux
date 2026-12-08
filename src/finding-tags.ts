import * as z from "zod";
import {
  MAX_FINDING_TAG_LENGTH,
  MAX_FINDING_TAGS,
  normalizeFindingTags,
} from "./finding-tag-rules.ts";

export {
  hasFindingTag,
  MAX_FINDING_TAGS,
  normalizeFindingTags,
  sameFindingTags,
} from "./finding-tag-rules.ts";

export const findingTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_FINDING_TAG_LENGTH);

export const findingTagsSchema = z
  .array(findingTagSchema)
  .max(MAX_FINDING_TAGS, `Use at most ${MAX_FINDING_TAGS} tags.`)
  .transform(normalizeFindingTags);
