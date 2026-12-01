import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import {
  outputHash,
  publicEnvironmentHash,
} from "../scripts/ci-vercel-build.mjs";

export async function deployableBuildFixture(
  directory: string,
  identity: {
    sha: string;
    tree: string;
    runId: string;
    projectId: string;
    orgId: string;
  },
) {
  const stash = join(directory, "artifact");
  await mkdir(join(stash, ".vercel/output"), { recursive: true });
  await writeFile(join(stash, ".vercel/output/config.json"), '{"version":3}');
  await writeFile(join(stash, ".vercel/output/app.js"), "tested application");
  // Provider output includes group-writable files. A release runner's umask
  // must not change these checked permission bits during archive extraction.
  await chmod(join(stash, ".vercel/output/app.js"), 0o664);
  await writeFile(
    join(stash, ".vercel/project.json"),
    JSON.stringify({ projectId: identity.projectId, orgId: identity.orgId }),
  );
  await promisify(execFile)("tar", ["-czf", "vercel-build.tgz", ".vercel"], {
    cwd: stash,
  });
  const receipt = {
    ...identity,
    runAttempt: "1",
    nodeMajor: 24,
    passed: true,
    buildId: "tested-build",
    environment: "production",
    outputSha256: await outputHash(join(stash, ".vercel/output")),
    publicEnvironmentSha256: publicEnvironmentHash({
      NEXT_PUBLIC_TEST: "production",
    }),
    archiveSha256: createHash("sha256")
      .update(await readFile(join(stash, "vercel-build.tgz")))
      .digest("hex"),
  };
  await writeFile(join(stash, "vercel-build.json"), JSON.stringify(receipt));
  return { stash, receipt };
}
