import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { safeAuthRedirect, authUrl } from "../app/auth-redirect.ts";
import {
  findingQueueQuerySchema,
  findingQueueUpdateSchema,
  workflowSchema,
} from "../src/finding-queue.ts";

test("invitation redirects stay on the Lux origin and keep the invitation path", async () => {
  assert.match(
    await readFile(new URL("../proxy.ts", import.meta.url), "utf8"),
    /"\/finding-invite\(\.\*\)"/,
  );
  const invite =
    "/?findingInvite=abcdefghijklmnopqrstuvwxyz0123456789#findings";
  assert.equal(safeAuthRedirect(invite), invite);
  assert.equal(safeAuthRedirect("https://example.com"), "/");
  assert.equal(safeAuthRedirect("//example.com"), "/");
  assert.equal(safeAuthRedirect("/\\example.com"), "/");
  assert.equal(safeAuthRedirect([invite]), "/");
  assert.equal(
    authUrl("/sign-up", invite),
    `/sign-up?redirect_url=${encodeURIComponent(invite)}`,
  );
});

test("queue filters and workflow changes have bounded valid contracts", () => {
  assert.equal(findingQueueQuerySchema.parse({ pageSize: 100 }).pageSize, 100);
  assert.throws(() => findingQueueQuerySchema.parse({ pageSize: 101 }));
  assert.throws(() => findingQueueUpdateSchema.parse({ unknown: true }));
  assert.throws(() =>
    workflowSchema.parse({
      states: [
        { key: "triage", name: "Triage", category: "open" },
        { key: "triage", name: "Closed", category: "canceled" },
      ],
    }),
  );
});
