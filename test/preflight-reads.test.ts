// Failures: checking an agent before a run asks for each limit, balance and
// setting after the one before it, and for some of them twice; a run over the
// monthly limit, or on a full server, is called ready; busy slots aren't a
// warning; another account's use or keys count; advice is missing.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { agentSchema } from "../src/domain.ts";
import { seal } from "../src/secrets.ts";

test(
  "checking an agent asks for its limits together and once",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const other = person();
      const project = await f.save("project", {
        name: "Shop",
        origin: "https://shop.example.com",
        mcps: [],
      });
      const agent = await f.save(
        "agent",
        agentSchema.parse({
          projectId: project,
          mode: "vanilla",
          execution: "openai_hosted",
          task: "Check the shop.",
          maxCostCents: 500,
          maxMinutes: 5,
        }),
      );
      for (const owner of [f.workspace, other])
        await f.pool.query(
          "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
          [owner, seal("sk-test-key", `${owner}:openai`)],
        );
      const spend = (owner: string, cents: number) =>
        f.pool.query(
          `INSERT INTO lux_usage(owner,month,cents) VALUES($1,date_trunc('month',now() AT TIME ZONE 'UTC')::date,$2)
           ON CONFLICT(owner,month) DO UPDATE SET cents=$2`,
          [owner, cents],
        );
      await spend(other, 900000);
      await spend(f.workspace, 700);
      const path = `/agents/${agent}/preflight`;
      const options = { method: "POST", body: {} };
      type Page = {
        ready: boolean;
        checks: { label: string; status: string; detail: string }[];
        settingsAdvice?: object;
        billingAccount: { provider: string; keys: unknown[] };
      };
      const check = async (label: string) => {
        const page = (await (await f.open(path, options)).json()) as Page;
        return page.checks.find((item) => item.label === label)!;
      };
      const read = await f.waits(t, path, options);
      assert.equal(read.result.status, 200);
      const page = (await read.result.json()) as Page;
      const count = (text: string) =>
        read.statements.filter((sql) => sql.includes(text)).length;
      assert.equal(count("LEFT JOIN lux_allowances"), 1);
      assert.equal(count("(SELECT count(*) FROM lux_jobs WHERE"), 1);
      assert(read.waits <= 19, `${read.waits} waits`);
      assert.equal(page.billingAccount.provider, "openai");
      assert.equal(page.billingAccount.keys.length, 1);
      assert(page.settingsAdvice);
      assert(page.checks.some((item) => item.label === "Run settings"));
      const allowance = page.checks.find(
        (item) => item.label === "Account allowance",
      )!;
      assert.equal(allowance.status, "pass");
      assert.match(allowance.detail, /\$7\.00 spent.*0 of 2 concurrent/);
      assert.equal((await check("Platform capacity")).status, "pass");

      await spend(f.workspace, 9700);
      assert.equal((await check("Account allowance")).status, "fail");
      await spend(f.workspace, 0);
      for (let i = 0; i < 2; i++)
        await f.save("run", {
          state: "running",
          execution: "openai_hosted",
          snapshot: { project: { id: project }, agent: { id: agent } },
        });
      const busy = await check("Account allowance");
      assert.equal(busy.status, "warning");
      assert.match(busy.detail, /2 of 2 concurrent/);
      await f.pool.query(
        "INSERT INTO lux_platform_limits(owner,concurrent_runs,monthly_cents) VALUES('__platform__',2,100000)",
      );
      assert.equal((await check("Platform capacity")).status, "warning");
      await spend("__platform__", 99900);
      assert.equal((await check("Platform capacity")).status, "fail");
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
