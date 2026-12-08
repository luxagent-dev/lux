// Browser parsing must agree with server validation at whitespace and length
// boundaries without importing the server schema into the initial bundle.
import test from "node:test";
import assert from "node:assert/strict";
import { findingTagSchema } from "../src/finding-tags.ts";
import { parseFindingTag } from "../src/finding-tag-values.ts";

test("browser tag values preserve the server's accepted values and limits", () => {
  for (const value of [
    "",
    " ",
    "tag",
    " Tag ",
    "a".repeat(40),
    "a".repeat(41),
    " café ",
    "\t\n",
  ]) {
    const server = findingTagSchema.safeParse(value);
    assert.equal(parseFindingTag(value), server.success ? server.data : null);
  }
});
