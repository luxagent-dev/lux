// Failures: a change checks the same person's access again and again under one
// lock; a person removed just before the lock can still make the change; access
// that the change itself ends is not noticed; another person, or a request
// without the lock, relies on somebody else's check.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import {
  requireAccountNotDeleted,
  withCustomerOperation,
} from "../src/account-status.ts";
import {
  currentWorkspaceRequest,
  withSavedWorkspaceRequest,
  withWorkspaceRequest,
} from "../src/workspace-request.ts";
import { PostgresStore } from "../src/postgres.ts";

const person = () => `user_${randomUUID().replaceAll("-", "")}`;

test(
  "a change checks access once under the account lock",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("access-check-once");
    t.after(() => f.close());
    const statements: string[] = [];
    let beforeLock: (() => Promise<unknown>) | undefined;
    const query = pg.Client.prototype.query;
    t.mock.method(
      pg.Client.prototype,
      "query",
      async function (this: pg.Client, ...args: unknown[]) {
        const sql = String(args[0]);
        statements.push(sql);
        if (sql === "BEGIN" && beforeLock) {
          const work = beforeLock;
          beforeLock = undefined;
          await work();
        }
        return query.apply(this, args as never);
      },
    );
    const locked = () => statements.slice(statements.indexOf("BEGIN"));
    const count = (table: string) =>
      locked().filter((sql) => new RegExp(`FROM ${table}\\b`).test(sql)).length;

    const alice = person(),
      bob = person();
    const workspace = (
      await f.call(alice, "/workspaces", "POST", { name: "Acme" })
    ).data.owner as string;
    await f.pool.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'admin')",
      [workspace, `clerk:${bob}`],
    );
    const create = (user: string) => {
      statements.length = 0;
      return f.call(
        user,
        "/projects",
        "POST",
        { name: "Shop", origin: "https://shop.example.test" },
        workspace,
      );
    };
    const made = await create(bob);
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const checks = {
      member: count("lux_workspace_members"),
      sso: count("lux_workspace_sso"),
      directory: count("lux_workspace_directory"),
      deleted: locked().filter((sql) => sql.endsWith("deleted_at IS NOT NULL"))
        .length,
    };
    assert.deepEqual(checks, {
      member: 1,
      sso: 1,
      directory: 1,
      deleted: 1,
    });

    const revoke = (user: string) =>
      f.pool.query(
        "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2",
        [workspace, `clerk:${user}`],
      );
    beforeLock = () => revoke(bob);
    assert.equal((await create(bob)).status, 403);
    assert.equal(
      (
        await f.pool.query(
          "SELECT 1 FROM lux_records WHERE owner=$1 AND kind='project'",
          [workspace],
        )
      ).rowCount,
      1,
    );

    // The check holds only for the same request, until something is changed.
    const store = new PostgresStore(workspace);
    const as = <T>(user: string, work: () => Promise<T>) =>
      withWorkspaceRequest(
        new Request("https://lux.test/api/projects", {
          method: "POST",
          headers: { "x-lux-workspace": workspace },
        }),
        `clerk:${user}`,
        undefined,
        work,
      );
    const change = (work: () => Promise<unknown>) =>
      as(alice, () =>
        withCustomerOperation(() => store.transaction(async () => work())),
      );
    await assert.rejects(
      change(async () => {
        await store.query(
          "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2",
          [workspace, `clerk:${alice}`],
        );
        await requireAccountNotDeleted(store);
      }),
      { status: 403 },
    );
    await change(async () => {
      await requireAccountNotDeleted(store);
      // Someone else's saved request gets its own check in the same change.
      const carol = person();
      await f.pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'admin')",
        [workspace, `clerk:${carol}`],
      );
      await withSavedWorkspaceRequest(
        store,
        { ...currentWorkspaceRequest()!, actor: `clerk:${carol}` },
        async () => {
          await revoke(carol);
          await assert.rejects(requireAccountNotDeleted(store), {
            status: 403,
          });
        },
      );
      const other = new PostgresStore(`clerk:${person()}`);
      await assert.rejects(requireAccountNotDeleted(other), { status: 403 });
    });
  },
);
