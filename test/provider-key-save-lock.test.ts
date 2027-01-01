// Failures: saving a key holds the account while the provider checks it; a key
// is replaced although a run began to use the old one meanwhile; a refused key is
// saved; the provider is asked about a key that can't be saved, or when only a
// name changes or a key is removed.
import test from "node:test";
import assert from "node:assert/strict";
import { accountFree } from "./account-free.ts";
import { pageFixture, person } from "./page-fixture.ts";
import { saveOpenAIKey } from "../src/account-openai.ts";
import {
  changeProviderKey,
  changeSavedProviderKey,
} from "../src/account-provider-keys.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  providerKeyCatalog,
  selectedProviderKey,
} from "../src/provider-key-storage.ts";

test("a provider checks a new key while the account stays free", async (t) => {
  const f = await pageFixture();
  const owner = person();
  const store = new PostgresStore(owner, f.pool);
  let asked: string[] = [],
    free: boolean[] = [],
    status = 200,
    meanwhile = async () => {};
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      asked.push(new URL(request.url).hostname);
      free.push(await accountFree(f.pool, owner));
      await meanwhile();
      if (status !== 200)
        return Response.json(
          {
            type: "error",
            error: { type: "authentication_error", message: "No" },
          },
          { status },
        );
      return Response.json({ object: "list", data: [], has_more: false });
    },
  );
  const reset = () => {
    asked = [];
    free = [];
    status = 200;
    meanwhile = async () => {};
  };
  const inUse = async (model: string, providerKeyId = "default") => {
    const id = await f.save(
      "run",
      { state: "running", model, providerKeyId },
      owner,
    );
    return () =>
      f.pool.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
        owner,
        id,
      ]);
  };
  const busy = { status: 409, message: /runs and finish their cleanup/ };
  try {
    for (const { save, provider, model, id } of [
      {
        save: (apiKey: string) => saveOpenAIKey(store, { apiKey }),
        provider: "openai" as const,
        model: "gpt-5.6-terra",
        id: "default",
      },
      {
        save: (apiKey: string) =>
          changeProviderKey(store, "anthropic", { apiKey }),
        provider: "anthropic" as const,
        model: "claude-sonnet-5-5",
        id: "default",
      },
      {
        save: (apiKey: string) =>
          changeSavedProviderKey(store, {
            provider: "anthropic",
            id: "team",
            name: "Team",
            apiKey,
          }),
        provider: "anthropic" as const,
        model: "claude-sonnet-5-5",
        id: "team",
      },
    ]) {
      const saved = async () =>
        (await selectedProviderKey(store, provider, id)).apiKey;
      reset();
      await save("sk-first-key");
      assert.equal(await saved(), "sk-first-key");
      assert(asked.length > 0);
      assert(
        free.every((one) => one),
        `The account waited for ${provider}.`,
      );

      // A run begins with the old key while the provider looks at the new one.
      let end: () => Promise<unknown> = async () => {};
      meanwhile = async () => {
        meanwhile = async () => {};
        end = await inUse(model, id);
      };
      await assert.rejects(save("sk-second-key"), busy);
      assert.equal(await saved(), "sk-first-key");

      // While it runs, the provider isn't asked at all.
      reset();
      await assert.rejects(save("sk-second-key"), busy);
      assert.deepEqual(asked, []);
      await end();

      status = 401;
      await assert.rejects(save("sk-refused-key"), { status: 422 });
      assert.equal(await saved(), "sk-first-key");
      reset();
      await save("sk-second-key");
      assert.equal(await saved(), "sk-second-key");
    }

    reset();
    const again = { provider: "anthropic", id: "team", name: "Team" };
    await assert.rejects(
      changeSavedProviderKey(store, {
        ...again,
        apiKey: "sk-third-key",
        createOnly: true,
      }),
      { status: 409, message: /already exists/ },
    );
    await changeSavedProviderKey(store, { ...again, name: "Renamed" });
    const names = async () =>
      (await providerKeyCatalog(store)).keys
        .filter((key) => key.provider === "anthropic")
        .map((key) => key.name);
    assert((await names()).includes("Renamed"));
    await changeSavedProviderKey(
      store,
      { provider: "anthropic", id: "team" },
      true,
    );
    assert(!(await names()).includes("Renamed"));
    await changeProviderKey(store, "anthropic", undefined, true);
    await assert.rejects(selectedProviderKey(store, "anthropic", "default"));
    assert.deepEqual(asked, []);

    // The account is deleted while the provider answers.
    meanwhile = async () => {
      meanwhile = async () => {};
      await f.pool.query(
        "UPDATE lux_openai_keys SET deleted_at=now() WHERE owner=$1",
        [owner],
      );
    };
    await assert.rejects(
      changeProviderKey(store, "anthropic", { apiKey: "sk-late-key" }),
      { status: 403 },
    );
  } finally {
    await f.close();
  }
});
