// Failures: every check of a private repository waits for two GitHub answers
// one after the other; access is given when only one of them allows it; an
// outage counts as lost access, or lost access as an outage; the wrong reason
// is reported; the limited token covers more than one repository.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { openPrivateRepository } from "../src/private-repositories.ts";
import { seal } from "../src/secrets.ts";
import { PostgresStore } from "../src/postgres.ts";
import { pageFixture, person } from "./page-fixture.ts";
import {
  INSTALLATION_ID,
  privateGithub,
  REPOSITORY_ID,
} from "./private-github.ts";

test("a private repository's two access checks go together", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  Object.assign(process.env, {
    LUX_PRIVATE_REPOSITORIES: "on",
    GITHUB_APP_SLUG: "lux-test",
    GITHUB_APP_ID: "1234",
    GITHUB_APP_CLIENT_ID: "client-test",
    GITHUB_APP_CLIENT_SECRET: "secret-test",
    GITHUB_APP_WEBHOOK_SECRET: "webhook-test",
    GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString(),
  });
  const github = privateGithub(Buffer.alloc(0), "a".repeat(40));
  const answer = globalThis.fetch;
  let open = 0,
    most = 0,
    slow = "";
  globalThis.fetch = async (input, init) => {
    const url = new Request(input, init).url;
    most = Math.max(most, ++open);
    await new Promise((done) =>
      setTimeout(done, slow && url.includes(slow) ? 120 : 40),
    );
    open--;
    return answer(input, init);
  };
  const connect = async () => {
    const store = new PostgresStore(person(), f.pool);
    const project = randomUUID();
    await store.query(
      `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box,connected_by)
       VALUES($1,$2,'acme',99,$3,$1)`,
      [
        store.owner,
        INSTALLATION_ID,
        seal("user-token", `${store.owner}:${INSTALLATION_ID}:github:access`),
      ],
    );
    await store.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
      [
        store.owner,
        project,
        {
          id: project,
          name: "acme/secret",
          origin: "https://github.com/acme/secret",
          createdAt: new Date().toISOString(),
        },
      ],
    );
    await store.query(
      `INSERT INTO lux_private_repositories(owner,project_id,installation_id,repository_id,repository_owner_id,repository_name,added_by)
       VALUES($1,$2,$3,$4,100,'acme/secret',$1)`,
      [store.owner, project, INSTALLATION_ID, REPOSITORY_ID],
    );
    return () => openPrivateRepository(store, project);
  };
  try {
    const check = await connect();
    const access = await check();
    assert.equal(access!.token, "one-repository");
    assert.equal(most, 2);
    assert.deepEqual(github.tokens, [
      { repository_ids: [REPOSITORY_ID], permissions: { contents: "read" } },
    ]);

    // Both have to allow it, whichever answers first.
    for (slow of ["access_tokens", "/repositories/"]) {
      github.userCanRead = false;
      await assert.rejects((await connect())(), { status: 409 });
      github.userCanRead = true;
      github.included = false;
      await assert.rejects((await connect())(), { status: 409 });
      github.included = true;
      // An outage is not lost access. The same check works again later.
      const later = await connect();
      github.down = true;
      await assert.rejects(later(), (error: Error) => {
        assert.notEqual(error.name, "RepositoryAccessLost");
        return true;
      });
      github.down = false;
      assert.equal((await later())!.token, "one-repository");
    }
    assert.equal(open, 0);
  } finally {
    github.restore();
    await f.close();
  }
});
