import { randomUUID } from "node:crypto";
import type { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

export async function directoryCompany(
  store: PostgresStore,
  actor: string,
  index: number,
) {
  const { owner } = store;
  const automationId = randomUUID();
  await store.query(
    "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Offline','clerk:user_batch')",
    [owner],
  );
  await store.query(
    "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'admin')",
    [owner, actor],
  );
  await store.query(
    "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision,required_since) VALUES($1,$2,$3,gen_random_uuid(),now())",
    [owner, `org_fixture${index}`, `ent_fixture${index}`],
  );
  await store.query(
    "INSERT INTO lux_workspace_directory(owner,enabled,roles,revision) VALUES($1,true,$2,gen_random_uuid())",
    [owner, { "org:admin": "admin" }],
  );
  await store.query(
    "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,created_by) VALUES($1,$2,'Checks','operator',$3)",
    [automationId, owner, actor],
  );
  await store.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal("offline", `${owner}:openai`)],
  );
  return automationId;
}

export async function directoryGrant(
  store: PostgresStore,
  actor: string,
  id: string,
  automationId: string,
) {
  const { owner } = store;
  // Offline setup has no signed-in administrator, so it selects the account
  // in the stored record. The grant below is what the dispatcher checks.
  await store.query(
    "UPDATE lux_records SET data=data||jsonb_build_object('automationId',$3::text) WHERE owner=$1 AND kind='agent' AND id=$2",
    [owner, id, automationId],
  );
  await store.query(
    "INSERT INTO lux_automation_grants(owner,agent_id,service_account_id,actor) VALUES($1,$2,$3,$4)",
    [owner, id, automationId, actor],
  );
}
