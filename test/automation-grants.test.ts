import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import { requireAutomationAuthority } from "../src/automation-grants.ts";
import { workspaceAutomationAccess } from "../src/service-accounts.ts";
import { withSavedWorkspaceRequest } from "../src/workspace-request.ts";

test("only an administrator or a token for the selected account can assign it", async () => {
  const owner = `workspace:${randomUUID()}`;
  const store = new PostgresStore(owner, new Pool());
  const agent = { id: randomUUID(), automationId: randomUUID() };
  let role = "operator";
  let granted = true;
  // The service account stays active when the independent agent grant ends.
  store.query = async (sql) => {
    const rows = sql.includes("FROM lux_automation_grants")
      ? granted
        ? [{ actor: "member" }]
        : []
      : sql.includes("FROM lux_workspace_members") ||
          sql.includes("FROM lux_workspace_service_accounts")
        ? [{ role, id: agent.automationId }]
        : [];
    return {
      rows,
      rowCount: rows.length,
      fields: [],
      command: "SELECT",
      oid: 0,
    };
  };
  const select = (scopes: string[], serviceAccountId?: string) =>
    withSavedWorkspaceRequest(
      store,
      {
        actor: serviceAccountId ? `service:${serviceAccountId}` : "member",
        owner,
        company: true,
        scopes,
        delegatedScopes: scopes,
        serviceAccountId,
        serviceTokenId: serviceAccountId ? randomUUID() : undefined,
        method: "POST",
        path: "/api/agents",
      },
      async () => requireAutomationAuthority(store, agent.automationId),
    );
  const denied = { status: 403 };
  const full = ["admin", "write", "run"];
  const limited = ["write", "run"];
  await assert.rejects(select(full), denied);
  await assert.rejects(select(limited, randomUUID()), denied);
  await assert.rejects(select(["write"], agent.automationId), denied);
  assert.ok(await select(limited, agent.automationId));
  role = "admin";
  await assert.rejects(select(limited), denied);
  assert.ok(await select(full));
  assert.equal(
    (await workspaceAutomationAccess(store, agent))?.serviceAccountId,
    agent.automationId,
  );
  granted = false;
  await assert.rejects(workspaceAutomationAccess(store, agent), denied);
  assert.ok(await workspaceAutomationAccess(store));
});
