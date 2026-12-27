// Failures this catches, listed before the code was written: a pull request
// comment with a stop reason that is not listed; a waiting comment that skips
// the list; a reason missing in Lux.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  commitId,
  previewChecksFixture,
  REPOSITORY,
} from "./preview-checks-fixture.ts";

const REASON = "A reason added later";
let app: Awaited<ReturnType<typeof previewChecksFixture>>;
before(async () => {
  app = await previewChecksFixture();
});
after(() => app.close());

test("a preview comment leaves out a reason that is not listed", async () => {
  const saved = await fetch(`${app.origin}/api/v1/deployments/github/rules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      installationId: 12,
      repositoryId: REPOSITORY.id,
      repositoryName: REPOSITORY.full_name,
      agentId: app.agent.id,
      environment: "preview",
      maxRunsPerDay: 20,
    }),
  });
  assert.equal(saved.ok, true, await saved.text());
  const sha = commitId("stopped");
  app.push({
    number: 42,
    title: "Add gift wrapping to checkout",
    body: "",
    sha,
    state: "open",
    files: [],
  });
  await app.deploy({ sha, url: "https://shop-one.previews.example" });
  await app.tick();
  const check = (await app.checks()).find((item) => item.sha === sha)!;
  assert.equal(check.state, "running", check.reason!);
  let run = await app.store.get("run", check.run_id!);
  for (let i = 0; i < 3 && run.state === "queued"; i++) {
    await app.tick();
    run = await app.store.get("run", run.id);
  }
  assert.equal(run.state, "running");
  await app.openBrowser(run);

  await app.store.update("run", run.id, {
    state: "stopping",
    stopReason: REASON,
  });
  for (let i = 0; i < 4; i++) await app.tick();
  assert.equal(app.github.comments.length, 1);
  const comment = app.github.comments[0]!;
  assert(!comment.body.includes(REASON));
  assert.match(
    comment.body,
    /\n\nTesting stopped early\. The reason is in Lux\.\n\n/,
  );

  // Lux still shows the reason.
  run = await app.store.get("run", run.id);
  assert.equal(run.stopReason, REASON);
  const seen = await fetch(
    `${app.origin}/api/v1/deployments/github/preview-checks/${check.id}`,
  );
  assert.equal(seen.status, 200);
  assert.match(await seen.text(), new RegExp(REASON));

  // A comment that is waiting to be posted.
  const heading = comment.body.split(
    "Testing stopped early. The reason is in Lux.",
  )[0]!;
  const waiting = () =>
    app.pool.query(
      "UPDATE lux_preview_checks SET state='reporting',reason=$2 WHERE id=$1",
      [check.id, `${heading}Why it stopped: ${REASON}\n\nTested commit 1.`],
    );
  const posted = `${heading}Testing stopped early. The reason is in Lux.\n\nTested commit 1.`;
  await waiting();
  await app.tick();
  assert.equal(comment.body, posted);
  comment.body = heading;
  await app.pool.query("DELETE FROM lux_records WHERE id=$1", [run.id]);
  await waiting();
  await app.tick();
  assert.equal(comment.body, posted);
});
