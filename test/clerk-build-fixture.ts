import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Route } from "playwright";

export function clerkBuildFixture(
  directory = ".",
  checkedBuild = process.env.LUX_CI_PRODUCTION_BUILD === "true",
) {
  const publishableKey: string = checkedBuild
    ? JSON.parse(readFileSync(resolve(directory, "next-build.json"), "utf8"))
        .publicConfiguration?.clerkPublishableKey
    : "pk_live_Y2xlcmsubHV4LnRlc3Qk";
  assert.equal(
    typeof publishableKey,
    "string",
    "The checked build must record its public Clerk key.",
  );
  const encoded = /^pk_(?:live|test)_([A-Za-z0-9+/=_-]+)$/.exec(
    publishableKey,
  )?.[1];
  assert(encoded, "Invalid public Clerk build configuration.");
  const frontend = Buffer.from(encoded, "base64").toString("utf8");
  assert(frontend.endsWith("$"));
  const host = frontend.slice(0, -1);
  assert.match(host, /^[a-z0-9.-]+$/i);
  const deploymentId = checkedBuild
    ? JSON.parse(
        readFileSync(
          resolve(directory, ".next/required-server-files.json"),
          "utf8",
        ),
      ).config?.deploymentId
    : undefined;
  assert(deploymentId === undefined || typeof deploymentId === "string");
  return { publishableKey, issuer: `https://${host}`, deploymentId };
}

// When a page's own route is removed, Playwright lets a request go that is
// being refused at that moment, and the refusal throws. Nothing answers at
// Clerk's test address, so that request fails either way.
export const refuseClerk = (route: Route) => route.abort().catch(() => {});
