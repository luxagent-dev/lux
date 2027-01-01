import { createLux } from "./local-server.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { seedRunState } from "./run-fixture.ts";
import { mkdtemp } from "node:fs/promises";
const app = await createLux({
  directory: await mkdtemp("/tmp/lux-repo-"),
  worker: false,
  port: Number(process.env.PREVIEW_PORT || 45832),
});
const names = [
  "atlas/storefront",
  "atlas/api",
  "harbor/api",
  "atlas/subscription-billing-service",
  "atlas/ios",
  "harbor/docs",
];
const count = Number(process.env.REPOSITORIES || 6);
while (names.length < count) names.push("atlas/service-" + (names.length + 1));
names.length = count;
const projects = [];
for (const name of names) {
  const p = app.store.insert(
    "project",
    projectSchema.parse({ name, origin: "https://shop.example" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ name: "Checkout", projectId: p.id }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  projects.push({ projectId: p.id, runId: run.id });
}
const titles = [
  "Cart total ignores the discount",
  "Deleted keys still work",
  "Refunds appear twice",
  "Renewal skips the trial period",
  "Saved addresses disappear",
  "Search drops the last word",
  "Orders repeat after a retry",
  "Cart resets on sign-in",
  "Exports omit the last page",
  "Apple Pay opens a blank sheet",
  "Coupon expires a day early",
  "Order history skips refunds",
];
for (let i = titles.length - 1; i >= 0; i--) {
  const f = app.store.insert("finding", {
    ...projects[[0, 1, 2, 3, 4, 5, 1, 0, 2, 4, 0, 1][i]! % count]!,
    title: titles[i]!,
    surface:
      "https://shop.example/" +
      [
        "checkout",
        "keys",
        "refunds",
        "billing",
        "profile",
        "search",
        "orders",
        "cart",
        "exports",
        "payment",
        "coupons",
        "orders",
      ][i],
    severity: (["high", "medium", "high", "low"] as const)[i % 4]!,
    status: "confirmed",
    impact: "Wrong result",
    suggestedFix: "",
    expected: "Correct result",
    actual: "Wrong result",
    steps: "Open the page",
    basis: "Saved data",
    verification: "Reproduced",
    evidenceIds: [],
    fingerprint: "repo-" + i,
  });
  const date = new Date(Date.now() - (i + 1) * 420000).toISOString();
  app.store.db
    .prepare(
      "UPDATE records SET data=json_set(data,'$.createdAt',?,'$.updatedAt',?) WHERE id=?",
    )
    .run(date, date, f.id);
}
console.log(app.origin);
