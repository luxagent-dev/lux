// Failures: connecting GitHub asks who the person is and about the installation
// one after another; someone who can't use the installation is told something
// else, or is connected; a suspended installation connects; a failed question
// ends the process because nobody waits for it; the second page is skipped.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import {
  finishInstallation,
  installationAuthorization,
  installationStart,
} from "../src/github-deployments.ts";
import { PostgresStore } from "../src/postgres.ts";

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test(
  "connecting GitHub asks its questions together",
  { timeout: 120000 },
  async () => {
    const f = await pageFixture();
    Object.assign(process.env, {
      GITHUB_APP_SLUG: "lux-test",
      GITHUB_APP_ID: "1234",
      GITHUB_APP_CLIENT_ID: "client-test",
      GITHUB_APP_CLIENT_SECRET: "secret-test",
      GITHUB_APP_WEBHOOK_SECRET: "webhook-test",
      GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", {
        modulusLength: 2048,
      }).privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    const transport = globalThis.fetch;
    let open = 0,
      most = 0,
      page = 1,
      suspended = false,
      broken = false;
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      most = Math.max(most, ++open);
      await pause(30);
      open--;
      if (url.pathname === "/login/oauth/access_token")
        return Response.json({ access_token: "user-token" });
      if (url.pathname === "/user/installations") {
        const asked = Number(url.searchParams.get("page"));
        return Response.json({
          installations: Array.from(
            { length: asked < page ? 100 : 1 },
            (_, i) => ({
              id: asked === page ? 12 : 1000 + i,
            }),
          ),
        });
      }
      if (broken) return new Response("{}", { status: 404 });
      if (url.pathname === "/user") return Response.json({ id: 99 });
      assert.equal(url.pathname, "/app/installations/12");
      return Response.json({
        account: { login: "acme" },
        suspended_at: suspended ? "2026-12-01T00:00:00Z" : null,
      });
    };
    const unhandled: unknown[] = [];
    const note = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", note);
    try {
      const actor = person();
      const store = new PostgresStore(actor, f.pool);
      const connect = async () => {
        most = 0;
        const { cookie, url } = installationStart(actor, undefined, actor);
        const state = new URL(url).searchParams.get("state")!;
        const next = installationAuthorization(
          cookie,
          actor,
          state,
          "12",
          actor,
        );
        await finishInstallation(store, next.cookie, state, "code", actor);
      };
      const saved = async () =>
        (
          await f.pool.query(
            "SELECT account_login,github_user_id::int AS person FROM lux_github_installations WHERE owner=$1",
            [actor],
          )
        ).rows;

      page = 9;
      suspended = true;
      await assert.rejects(connect(), /suspended/);
      page = 11;
      broken = true;
      await assert.rejects(connect(), /cannot use this installation/);
      await pause(60);
      assert.deepEqual(unhandled, []);
      assert.deepEqual(await saved(), []);

      page = 2;
      suspended = broken = false;
      await connect();
      assert.equal(most, 3);
      assert.deepEqual(await saved(), [{ account_login: "acme", person: 99 }]);
    } finally {
      process.off("unhandledRejection", note);
      globalThis.fetch = transport;
      await f.close();
    }
  },
);
