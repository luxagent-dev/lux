// Failures: deployment-only preflight still requires a payment key/allowance;
// an opt-out reaches a paid API; an optional setting disables Vercel validation.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("deployment-only preflight uses only Vercel and paid entry point rejects opt-out", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-optional-preflight-"));
  try {
    const transport = join(directory, "transport.mjs");
    await writeFile(
      transport,
      `globalThis.fetch = async url => { if (!String(url).startsWith('https://api.vercel.com/')) throw Error('Unexpected paid API'); return Response.json({id:'project',accountId:'team'}); };`,
    );
    const env = {
      ...process.env,
      VERCEL_TOKEN: "synthetic",
      VERCEL_ORG_ID: "team",
      VERCEL_PROJECT_ID: "project",
      LUX_RELEASE_LIVE_ACCEPTANCE: "false",
      LUX_RELEASE_API_TOKEN: "",
      LUX_RELEASE_ACCEPTANCE_ALLOWANCE_CENTS: "",
    };
    const run = promisify(execFile);
    await run(
      process.execPath,
      [
        "--import",
        transport,
        new URL("../scripts/release-preflight.mjs", import.meta.url).pathname,
      ],
      { cwd: directory, env },
    );
    const receipt = JSON.parse(
      await readFile(join(directory, "release-preflight.json"), "utf8"),
    );
    assert.deepEqual(receipt.checks, [
      { name: "Vercel project", passed: true },
    ]);
    await assert.rejects(
      run(
        process.execPath,
        [
          new URL("../scripts/release-acceptance.mjs", import.meta.url)
            .pathname,
        ],
        { cwd: directory, env },
      ),
      /Live acceptance is disabled/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
