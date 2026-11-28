// Risks: selecting tools erases a saved plan; deselection leaves an invalid plan;
// a finding for an unselected CLI is accepted.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  selectClis,
  softwareSurfaces,
  softwarePlanSchema,
} from "../src/software-plan.ts";
test("CLI selection preserves existing configuration and clears an empty catalog plan", () => {
  const selected = selectClis(undefined, ["gh@2.106.0", "jq@1.8.2"]);
  assert.deepEqual(selected?.clis, ["gh@2.106.0", "jq@1.8.2"]);
  assert.deepEqual(softwareSurfaces(selected!), [
    "command://gh/",
    "command://jq/",
  ]);
  assert.equal(selectClis(selected, []), undefined);
  const legacy = softwarePlanSchema.parse({
    packages: [{ name: "example", version: "1.0.0" }],
    commands: [{ program: "example", prefix: ["list"], purpose: "List" }],
  });
  assert.deepEqual(selectClis(selectClis(legacy, ["gh@2.106.0"]), []), legacy);
});
