import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, rm } from "node:fs/promises";
import { buildKeys, namesInArchive } from "./ci-shared-app.mjs";
import {
  saveProductionBuild,
  productionBuildIdentity,
} from "./ci-production-build.mjs";
const sha = productionBuildIdentity().sha;
const run = (c, a) =>
  execFileSync(c, a, {
    stdio: "inherit",
    env: {
      ...process.env,
      LUX_BUILD_SOURCE_SHA: sha,
      LUX_CI_PREBUILD: "true",
      LUX_DEPLOYMENT_ID: sha.slice(0, 32),
    },
  });
run("bun", ["run", "build"]);
run("node", ["scripts/build-web.mjs"]);
const keys = await buildKeys(".");
const started = performance.now();
await saveProductionBuild({
  settings: {
    PLANTED_SECRET: randomBytes(20).toString("hex"),
    WORD: "production",
  },
  clerkPublishableKey: process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
  browserAssets: true,
});
console.log(
  `KEYS copy made and searched in ${Math.round(performance.now() - started)} ms`,
);
const named = keys.map((key, index) => [`key ${index + 1}`, key]);
console.log(
  "KEYS found in shared copy:",
  (await namesInArchive("next-build.tgz", named)).length,
);
console.log(
  "KEYS deployable build unchanged:",
  JSON.stringify(await buildKeys(".")) === JSON.stringify(keys),
);
await cp("next-build.tgz", "/tmp/copy.tgz");
execFileSync("mkdir", ["-p", "/tmp/copy"]);
execFileSync("tar", ["-xzf", "/tmp/copy.tgz", "-C", "/tmp/copy"]);
const shared = await buildKeys("/tmp/copy");
console.log(
  "KEYS shared copy has different keys:",
  shared.every((key) => !keys.includes(key)),
);
await rm("/tmp/copy", { recursive: true });
