// Failures: a run waits for each API token to be saved at the provider before
// the next one starts; a provider that keeps its tokens in one record loses one;
// a token goes missing or gets another's value or hosts; one refusal leaves
// other saves running while cleanup starts, or marks the vault ready.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";
import { saveApiCredential } from "../src/api-credentials.ts";
import {
  GoogleAgentsAPI,
  memoryGoogleJournal,
} from "../src/google-provider.ts";
import { AgentsAPI } from "../src/provider.ts";
import { prepareRunVault } from "../src/run-vault.ts";

const NAMES = Array.from({ length: 8 }, (_, i) => `Token ${i}`);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test(
  "a run saves its API tokens at the provider together",
  { timeout: 120000 },
  async () => {
    const f = await pageFixture();
    try {
      const project = await f.save("project", {
        name: "Shop",
        origin: "https://shop.example.com",
      });
      for (const [i, name] of NAMES.entries())
        await saveApiCredential(f.store, project, {
          name,
          value: `secret-value-${i}`,
          hosts: [`api${i}.example.com`],
        });
      const prepare = async (together: boolean, refuse?: string) => {
        const id = await f.save("run", {
          agentId: randomUUID(),
          state: "running",
          sessionAttempt: randomUUID(),
          apiVault: { operationId: randomUUID(), state: "creating" },
          snapshot: {
            agent: { apiCredentials: NAMES },
            project: { id: project },
          },
        });
        let open = 0,
          most = 0;
        const saved: Record<string, unknown> = {};
        const api = Object.assign(new AgentsAPI("unused"), {
          savesTokensTogether: together,
          vaultCreate: async () => ({ id: "vault_1", metadata: {} }),
          vaultCredential: async (
            vault: string,
            { name, auth }: Parameters<AgentsAPI["vaultCredential"]>[1],
          ) => {
            assert.equal(vault, "vault_1");
            most = Math.max(most, ++open);
            await pause(name === refuse ? 5 : 30);
            open--;
            if (name === refuse) throw new Error("Refused");
            saved[name] = [auth.secret_value, auth.networking.allowed_hosts];
          },
        });
        const run = await f.store.get("run", id);
        const result = await prepareRunVault(f.store, run, api).catch(
          (error: Error) => error,
        );
        // What was still running when the caller could start its cleanup.
        const left = open;
        const { apiVault } = await f.store.get("run", id);
        return { result, most, saved, left, state: apiVault?.state };
      };
      const all = Object.fromEntries(
        NAMES.map((name, i) => [
          name,
          [`secret-value-${i}`, [`api${i}.example.com`]],
        ]),
      );
      const fast = await prepare(true);
      assert.equal(fast.most, NAMES.length);
      assert.deepEqual(fast.saved, all);
      assert.equal(fast.state, "ready");
      assert(!(fast.result instanceof Error));
      assert.deepEqual(
        fast.result.credentials.map((item) => item.name).sort(),
        NAMES,
      );

      const single = await prepare(false);
      assert.equal(single.most, 1);
      assert.deepEqual(single.saved, all);
      assert.equal(single.state, "ready");
      assert.equal(
        new GoogleAgentsAPI("unused", memoryGoogleJournal())
          .savesTokensTogether,
        false,
      );
      assert.equal(new AgentsAPI("unused").savesTokensTogether, true);

      const refused = await prepare(true, NAMES[2]);
      assert(refused.result instanceof Error);
      assert.match(refused.result.message, /could not prepare/);
      assert.equal(refused.left, 0);
      assert.equal(refused.state, "creating");
    } finally {
      await f.close();
    }
  },
);
