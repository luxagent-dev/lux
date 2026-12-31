// Failures: turning on fixes, or starting one, asks GitHub about the app's
// access and the repository one after another; a missing permission is reported
// as something else; fixes turn on without both answers; a refusal leaves an
// unread failure that ends the process.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { projectSchema } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test("fix access is checked together", { timeout: 60000 }, async (t) => {
  const unhandled: unknown[] = [];
  const note = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", note);
  const f = await pageFixture();
  const owner = person();
  const store = new PostgresStore(owner, f.pool);
  let open = 0,
    most = 0,
    write = "write",
    push = true,
    slow = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.hostname, "api.github.com");
      assert.equal(request.method, "GET");
      assert.equal(request.headers.get("authorization"), "Bearer user-token");
      most = Math.max(most, ++open);
      await new Promise((done) =>
        setTimeout(done, url.pathname === slow ? 90 : 30),
      );
      open--;
      if (url.pathname === "/user/installations") {
        const others = Array.from({ length: 100 }, (_, id) => ({
          id: id + 100,
          permissions: {},
        }));
        return Response.json({
          installations:
            url.searchParams.get("page") === "1"
              ? others
              : [
                  {
                    id: 42,
                    permissions: { contents: write, pull_requests: "write" },
                  },
                ],
        });
      }
      assert.equal(url.pathname, "/repos/acme/shop");
      return Response.json({
        full_name: "acme/shop",
        private: false,
        default_branch: "main",
        permissions: { push },
      });
    },
  );
  try {
    await f.pool.query(
      `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box)
       VALUES($1,42,'acme',99,$2)`,
      [owner, seal("user-token", `${owner}:42:github:access`)],
    );
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://shop.example.com" }),
    );
    const turnOn = async (enabled = true) => {
      most = 0;
      const error = await f
        .open(`/projects/${project.id}/repairs`, {
          actor: owner,
          owner,
          method: "PUT",
          body: { enabled, repository: "acme/shop", installationId: 42 },
        })
        .then(() => undefined)
        .catch((error: Error) => error.message);
      const saved = (await store.get("project", project.id)).repairSettings;
      return { error, enabled: saved?.enabled ?? false };
    };
    for (const wait of ["/user/installations", "/repos/acme/shop"]) {
      slow = wait;
      write = "write";
      push = true;
      assert.deepEqual(await turnOn(), { error: undefined, enabled: true });
      assert.equal(most, 2);
      assert.equal((await turnOn(false)).enabled, false);
      assert.equal(most, 0);
      push = false;
      const blocked = await turnOn();
      assert.match(blocked.error!, /cannot push branches/);
      assert.equal(blocked.enabled, false);
      write = "read";
      const missing = await turnOn();
      assert.match(missing.error!, /needs Contents and Pull requests/);
      // The repository answer may still be on its way after a refusal.
      await new Promise((done) => setTimeout(done, 100));
      assert.equal(open, 0);
      const saved = await store.get("project", project.id);
      assert.equal(saved.repairSettings?.enabled, false);
    }
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", note);
    await f.close();
  }
});
