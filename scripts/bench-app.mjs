import { execFileSync } from "node:child_process";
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
await saveProductionBuild({
  clerkPublishableKey: process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
  browserAssets: true,
});
