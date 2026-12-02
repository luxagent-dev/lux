// Failures: a checked production build is tested with a different Clerk issuer;
// missing configuration silently selects a fake domain; private config leaks.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";

test("signed test sessions use the checked artifact's public Clerk domain", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-clerk-build-"));
  try {
    assert.throws(() => clerkBuildFixture(root, true));
    const key =
      "pk_live_" + Buffer.from("clerk.production.example$").toString("base64");
    await writeFile(
      join(root, "next-build.json"),
      JSON.stringify({
        publicConfiguration: {
          clerkPublishableKey: key,
          DATABASE_URL: "must-not-copy",
        },
      }),
    );
    await mkdir(join(root, ".next"));
    await writeFile(
      join(root, ".next/required-server-files.json"),
      JSON.stringify({
        config: {
          deploymentId: "checked-release-id",
          env: { PRIVATE_KEY: "must-not-copy" },
        },
      }),
    );
    const config = clerkBuildFixture(root, true);
    assert.equal(config.deploymentId, "checked-release-id");
    assert.equal(config.publishableKey, key);
    assert.equal(config.issuer, "https://clerk.production.example");
    assert.equal(JSON.stringify(config).includes("must-not-copy"), false);
    await writeFile(
      join(root, "next-build.json"),
      JSON.stringify({ publicConfiguration: {} }),
    );
    assert.throws(() => clerkBuildFixture(root, true));
    assert.equal(
      clerkBuildFixture(root, false).issuer,
      "https://clerk.lux.test",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
