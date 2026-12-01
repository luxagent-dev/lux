import { acceptanceRunLimitMicros } from "./release-allowance.mjs";
import { requireAcceptanceAllowance } from "./release-allowance.mjs";
import { releasePaymentMethod } from "./release-payment.mjs";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";

const liveAcceptance = process.env.LUX_RELEASE_LIVE_ACCEPTANCE !== "false";
for (const key of [
  "VERCEL_TOKEN",
  "VERCEL_ORG_ID",
  "VERCEL_PROJECT_ID",
  ...(liveAcceptance ? ["LUX_RELEASE_API_TOKEN"] : []),
])
  assert(process.env[key], `Missing ${key}.`);
if (liveAcceptance) requireAcceptanceAllowance();
const paymentMethod = releasePaymentMethod();
const checks = [
  [
    "Vercel project",
    `https://api.vercel.com/v9/projects/${encodeURIComponent(process.env.VERCEL_PROJECT_ID)}?teamId=${encodeURIComponent(process.env.VERCEL_ORG_ID)}`,
    process.env.VERCEL_TOKEN,
  ],
  ...(liveAcceptance
    ? [
        [
          "Acceptance account",
          `https://luxagent.dev/api/v1/account/${paymentMethod === "prepaid" ? "billing" : "openai-key"}`,
          process.env.LUX_RELEASE_API_TOKEN,
        ],
      ]
    : []),
];
await Promise.all(
  checks.map(async ([name, url, token]) => {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    });
    assert(response.ok, `${name} access failed (${response.status}).`);
    const detail = await response.json();
    if (name === "Vercel project") {
      assert.equal(detail.id, process.env.VERCEL_PROJECT_ID);
      assert.equal(detail.accountId, process.env.VERCEL_ORG_ID);
    }
    if (name === "Acceptance account" && paymentMethod === "customer_key") {
      assert(
        detail.configured && detail.validated && !detail.managed,
        "Save a validated OpenAI key in the acceptance account and enable customer-key billing before release. No key is copied automatically.",
      );
    }
    if (name === "Acceptance account" && paymentMethod === "prepaid") {
      assert.equal(detail.enabled, true, "Prepaid billing is unavailable.");
      assert.equal(
        detail.cardPresent,
        true,
        "The acceptance account needs a payment card.",
      );
      assert(
        detail.availableUsdMicros >= acceptanceRunLimitMicros,
        `The acceptance account needs $${(acceptanceRunLimitMicros / 1000000).toFixed(2)}. No automatic purchase is made.`,
      );
    }
  }),
);
await writeFile(
  "release-preflight.json",
  JSON.stringify(
    {
      checkedAt: new Date().toISOString(),
      checks: checks.map(([name]) => ({ name, passed: true })),
    },
    null,
    2,
  ),
);
console.log("Release access checks passed.");
