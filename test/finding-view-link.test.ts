// Failures: a filter is written into a list's address that the reader refuses,
// so Back, reload or a shared link shows an error instead of the list.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findingViewHash,
  findingViewLocation,
  findingViewQuerySchema,
} from "../src/finding-view-inputs.ts";

test("every on or off filter survives its own address", () => {
  const defaults = findingViewQuerySchema.parse({});
  const switches = Object.entries(defaults)
    .filter(([, value]) => typeof value === "boolean")
    .map(([name]) => name);
  assert(switches.includes("assignedToMe"));
  for (const name of switches) {
    const query = findingViewQuerySchema.parse({ [name]: true });
    assert.deepEqual(findingViewLocation(findingViewHash(query, "acme")), {
      query,
      workspaceOwner: "acme",
    });
  }
});
