import { randomUUID } from "node:crypto";
import type { PostgresStore } from "../src/postgres.ts";
import { MODEL } from "../src/domain.ts";
import { modelPrice } from "../src/models.ts";
import { fundedRunMinutes, reservePrepaid } from "../src/prepaid.ts";
import { recordReservation } from "../src/account-allowances.ts";

// Existing version 2 sessions still need cleanup after new prepaid starts stop.
export async function savedPrepaidRun(store: PostgresStore, agentId: string) {
  return store.transaction(async () => {
    const saved = await store.get("agent", agentId);
    const agent = {
      ...saved,
      maxMinutes: fundedRunMinutes(saved.maxMinutes, saved.maxCostCents),
    };
    const project = await store.get("project", agent.projectId);
    const model = agent.model || MODEL;
    const run = await reservePrepaid(
      store,
      await store.insert("run", {
        agentId,
        scheduled: false,
        source: "api",
        model,
        billing: {
          mode: "prepaid",
          modelPayer: "customer",
          markupPercent: 30,
          budgetIncludesMarkup: true,
          usageVersion: 2,
          modelPrice: modelPrice(model),
        },
        snapshot: { agent, project },
        state: "queued",
        phase: "explore",
        verifierSessionIds: [],
        actions: 0,
        deadline: Date.now() + agent.maxMinutes * 60000,
        cleanPasses: 0,
        discoveryVersion: 0,
      }),
    );
    const attempt = randomUUID();
    await store.query(
      "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at) VALUES($1,$2,'saved','saved',$3,$4)",
      [
        run.id,
        store.owner,
        attempt,
        new Date(Date.now() + (agent.maxMinutes + 15) * 60000),
      ],
    );
    await recordReservation(store, run.id, attempt, agent.maxMinutes + 10);
    return run;
  });
}
