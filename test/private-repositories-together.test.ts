// Failures: the picker waits for one GitHub installation after another; the
// repositories come in another order, or a public one is offered; a page is
// missing; saving or drafting for one installation asks about the others, or
// fails because another one is broken; a repository of another installation is
// accepted; a failure of one installation shows an incomplete list.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { seal } from "../src/secrets.ts";
import { workTogether } from "./work-together.ts";

test("private repositories of several installations are read together", async (t) => {
  const f = await pageFixture();
  const owner = person();
  const answers = workTogether();
  const asked: string[] = [];
  let broken = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      const installation = Number(
        url.pathname.match(/^\/user\/installations\/(\d+)\/repositories$/)![1],
      );
      const page = Number(url.searchParams.get("page"));
      asked.push(`${installation}:${page}`);
      await answers.work();
      if (installation === broken) return new Response("{}", { status: 404 });
      const size = page === 1 ? 100 : 2;
      return Response.json({
        total_count: 102,
        repositories: Array.from({ length: size }, (_, index) => ({
          id: installation * 1000 + (page - 1) * 100 + index,
          full_name: `acme${installation}/repo-${page}-${index}`,
          // One private repository on each page.
          private: index === 1,
        })),
      });
    },
  );
  const open = (path: string, method = "GET", body?: unknown) =>
    f.open(path, { actor: owner, owner, method, body });
  try {
    const project = await f.save("project", { name: "Shop" }, owner);
    for (const installation of [1, 2, 3])
      await f.pool.query(
        `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box)
         VALUES($1,$2,$3,9,$4)`,
        [
          owner,
          installation,
          `acme${installation}`,
          seal("token", `${owner}:${installation}:github:access`),
        ],
      );
    const list = "/issue-tracking/destinations?tracker=github";
    answers.expect(3);
    const offered = await (await open(list)).json();
    assert.equal(answers.most, 3);
    assert.equal(asked.length, 6);
    assert.equal(offered.length, 6);
    // Installations stay in groups, with their pages in order.
    for (let at = 0; at < 6; at += 2) {
      const { connection } = offered[at];
      assert.deepEqual(offered.slice(at, at + 2), [
        {
          tracker: "github",
          connection,
          destination: `${connection}001`,
          label: `acme${connection}/repo-1-1`,
        },
        {
          tracker: "github",
          connection,
          destination: `${connection}101`,
          label: `acme${connection}/repo-2-1`,
        },
      ]);
    }
    assert.deepEqual(
      offered.map((one: { connection: string }) => one.connection).sort(),
      ["1", "1", "2", "2", "3", "3"],
    );

    // A broken installation hides nothing from the picker.
    broken = 3;
    await assert.rejects(open(list));
    // It doesn't stop a choice from another one, which asks only about that one.
    const settings = `/projects/${project}/issue-tracking`;
    const save = async (destination: string, connection: string) =>
      open(settings, "PUT", {
        revision: (await (await open(settings)).json()).route.revision,
        tracker: "github",
        destination,
        connection,
        mode: "manual",
      });
    asked.length = 0;
    await assert.rejects(save("1001", "2"), { status: 409 });
    await assert.rejects(save("2000", "2"), { status: 409 });
    await assert.rejects(save("2001", "7"), { status: 409 });
    assert.deepEqual(asked, ["2:1", "2:2", "2:1", "2:2"]);
    asked.length = 0;
    assert.equal(
      (await (await save("2001", "2")).json()).label,
      "acme2/repo-1-1",
    );
    assert.deepEqual(asked, ["2:1", "2:2"]);

    const findingId = await f.save(
      "finding",
      {
        projectId: project,
        status: "confirmed",
        severity: "high",
        title: "Broken cart",
      },
      owner,
    );
    const { preview } = await (
      await open(`/projects/${project}/issue-preview`, "POST", { findingId })
    ).json();
    asked.length = 0;
    const draft = await (
      await open(`/projects/${project}/issue`, "POST", { findingId, preview })
    ).json();
    assert.match(
      draft.draft,
      /^https:\/\/github\.com\/acme2\/repo-1-1\/issues\/new/,
    );
    assert.deepEqual(asked, ["2:1", "2:2"]);
    broken = 2;
    await assert.rejects(
      open(`/projects/${project}/issue`, "POST", { findingId, preview }),
    );
  } finally {
    await f.close();
  }
});
