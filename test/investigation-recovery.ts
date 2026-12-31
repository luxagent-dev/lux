import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { enterpriseFixture } from "./enterprise-fixture.ts";

type Fixture = Awaited<ReturnType<typeof enterpriseFixture>>;

// A check must never run setup, even for a key that has never reached Lux.
export async function checkInvestigationReceipt(
  f: Fixture,
  user: string,
  workspace: string,
) {
  const body = { project: { origin: "https://github.com/northwind/invoices" } };
  const headers = { "idempotency-key": randomUUID() };
  const setup = (input: object) =>
    f.call(user, "/setup", "POST", input, workspace, undefined, headers);
  const empty = await setup({ check: body });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data, { agent: null });
  const created = await setup(body);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const saved = await setup({ check: body });
  assert.equal(saved.response.headers.get("idempotency-replayed"), "true");
  assert.equal(saved.data.agent.id, created.data.agent.id);
  assert.equal(
    (await setup({ check: { ...body, reuseProject: true } })).status,
    409,
  );
  await f.pool.query(
    "UPDATE lux_workspace_members SET role='viewer' WHERE owner=$1 AND actor=$2",
    [workspace, "clerk:" + user],
  );
  const denied = await setup({ check: body });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.agent, undefined);
  assert.equal(
    (await f.call(user, "/state", "GET", undefined, workspace)).data
      .investigationDraftKey,
    undefined,
  );
}
