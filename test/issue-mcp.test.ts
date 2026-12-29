import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { withApprovalStore } from "../src/issue-approver.ts";
import {
  decideActionApproval,
  readActionApproval,
} from "../src/action-approvals.ts";

test(
  "issue tools require project access and a separate browser decision for each action",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("issue-mcp");
    t.after(() => f.close());
    const person = "user_issues",
      actor = "clerk:" + person;
    const company = (
      await f.call(person, "/workspaces", "POST", { name: "Fieldwork" })
    ).data.owner;
    assert(company);
    const access = {
      owner: actor,
      id: randomUUID(),
      scopes: ["read", "write", "credentials"],
      kind: "token" as const,
    };
    await f.pool.query(
      "INSERT INTO lux_customer_tokens(id,owner,name,scopes,token_hash,expires_at) VALUES($1,$2,'Codex',$3,$1::uuid::text,now()+interval '1 day')",
      [access.id, actor, access.scopes],
    );
    for (const workspace of [undefined, company]) {
      const owner = workspace || actor;
      const linear = await installLinearFixture({ owner, pool: f.pool });
      try {
        const create = async (kind: string, data: object) => {
          const id = randomUUID();
          await f.pool.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
            [owner, kind, id, { id, ...data }],
          );
          return id;
        };
        const id = await create("project", { name: "Checkout" }),
          other = await create("project", { name: "Another" });
        const finding = (projectId = id) =>
          create("finding", {
            projectId,
            status: "suspected",
            verificationAutoAttemptedAt: new Date().toISOString(),
            severity: "critical",
            title: "private title",
            note: "never expose",
            runId: randomUUID(),
            createdAt: new Date().toISOString(),
          });
        const findingId = await finding(),
          wrong = await finding(other);
        const path = "/projects/" + id + "/issue";
        const api = (url: string, body?: object) =>
          f.call(person, url, body ? "PUT" : "GET", body, workspace);
        const team = (await api("/issue-tracking/destinations?tracker=linear"))
          .data[0];
        const settings = {
          tracker: "linear",
          connection: team.connection,
          destination: team.destination,
          mode: "manual",
          revision: null,
        };
        const saved = await api(path + "-tracking", settings);
        assert.equal(saved.status, 200);
        const grant = {
          accessId: access.id,
          revision: saved.data.revision,
          allowed: true,
        };
        const change = (allowed: boolean) =>
          api(path + "-access", { ...grant, allowed });
        const tool = async (name: string, args: object, who = access) => {
          const response = await callCustomerTool(
            name,
            { ...args, ...(workspace ? { workspace } : {}) },
            who,
          );
          const block = response.content[0]!;
          assert(block.type === "text");
          return JSON.parse(block.text);
        };
        const reader = { ...access, scopes: ["read"] };
        const list = await tool(
          "lux_get_projects_by_id_issue_tracking",
          { id },
          reader,
        );
        assert.equal(list.status, 200, JSON.stringify(list));
        assert.equal(list.result.findings.length, 1);
        assert.doesNotMatch(JSON.stringify(list), /private title|never expose/);
        const preview = (findingId: string) =>
          tool(
            "lux_post_projects_by_id_issue_preview",
            { id, body: { findingId } },
            reader,
          );
        assert.equal((await preview(wrong)).status, 404);
        const args = {
          id,
          body: {
            findingId,
            preview: (await preview(findingId)).result.preview,
          },
          idempotencyKey: randomUUID(),
        };
        const send = () => tool("lux_post_projects_by_id_issue", args);
        assert.equal((await send()).status, 403);
        assert.equal(
          (
            await tool("lux_call", {
              method: "PUT",
              path: path + "-access",
              body: grant,
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await tool("lux_put_projects_by_id_issue_tracking", {
              id,
              body: settings,
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await tool("lux_call", {
              method: "POST",
              path: "/findings/" + findingId + "/linear",
              body: {},
              idempotencyKey: randomUUID(),
            })
          ).status,
          403,
        );
        assert.equal((await change(true)).status, 200);
        assert.equal(
          (await tool("lux_post_projects_by_id_issue", args, reader)).status,
          403,
        );
        assert.equal(
          (
            await tool("lux_post_projects_by_id_issue", args, {
              ...access,
              id: randomUUID(),
            })
          ).status,
          403,
        );
        const pending = await send();
        assert.equal(pending.status, 403, JSON.stringify(pending));
        const approval = pending.result.approval.id;
        assert.equal((await send()).result.approval.id, approval);
        const request = await withApprovalStore(
          { owner: actor },
          approval,
          (store) => readActionApproval(store, approval),
        );
        assert.equal(request.accessName, "Codex");
        assert.equal(linear.created.length, 0);
        const approve = (
          key: string,
          duration = "once",
          decision = "approve",
        ) =>
          withApprovalStore(
            { owner: actor },
            key,
            (store) =>
              decideActionApproval(
                store,
                key,
                { decision, duration },
                undefined,
              ),
            decision,
          );
        await assert.rejects(
          withApprovalStore(
            { owner: "clerk:user_outside" },
            approval,
            (store) => readActionApproval(store, approval),
          ),
        );
        await assert.rejects(approve(approval, "always"));
        await approve(approval);
        await change(false);
        assert.equal((await send()).status, 403);
        await change(true);
        const replacement = (await send()).result.approval.id;
        assert.notEqual(replacement, approval);
        await approve(replacement);
        await create("run", {
          nativeCheck: { findingId },
          createdAt: new Date(Date.now() - 1000).toISOString(),
          state: "completed",
          fixResult: { status: "still_failing" },
        });
        const afterCheck = (await preview(findingId)).result;
        assert.equal(afterCheck.confirmed, true);
        assert.equal(
          afterCheck.preview,
          args.body.preview,
          "An unchanged approved issue survives reproduction",
        );
        const calls = await Promise.all([send(), send()]);
        assert(
          calls.some((r) => r.status === 200),
          JSON.stringify(calls),
        );
        assert.equal(linear.created.length, 1);
        assert.equal(
          linear.created[0]!.description,
          (await preview(findingId)).result.issue.body,
        );
        await send();
        assert.equal(linear.created.length, 1);
        const second = await finding();
        const link = async (issueId: string) =>
          tool("lux_call", {
            method: "POST",
            path,
            body: {
              findingId: second,
              preview: (await preview(second)).result.preview,
              issueId,
            },
            idempotencyKey: randomUUID(),
          });
        const deny = (await link(linear.existing.id)).result.approval.id;
        await approve(deny, "once", "deny");
        const next = (await link(linear.existing.id)).result.approval.id;
        assert.notEqual(deny, next);
        await approve(next);
        assert.equal((await link(linear.privateIssue.id)).status, 403);
        const result = await link(linear.existing.id);
        assert.equal(result.status, 200, JSON.stringify(result));
        assert.equal((await preview(second)).result.link.key, "ENG-81");
        assert.equal(linear.created.length, 1);
        const third = await finding();
        const pendingAction = {
          id,
          body: {
            findingId: third,
            preview: (await preview(third)).result.preview,
          },
          idempotencyKey: randomUUID(),
        };
        const requestThird = () =>
          tool("lux_post_projects_by_id_issue", pendingAction);
        const beforeChange = (await requestThird()).result.approval.id;
        await approve(beforeChange);
        assert.equal(
          (
            await api(path + "-tracking", {
              ...settings,
              revision: saved.data.revision,
              mode: "high",
            })
          ).status,
          200,
        );
        assert.equal((await requestThird()).status, 403);
        assert.equal(linear.created.length, 1);
        const audit = await f.pool.query(
          "SELECT DISTINCT outcome FROM lux_issue_activity WHERE owner=$1 AND access_id=$2",
          [owner, access.id],
        );
        assert.deepEqual(
          new Set(audit.rows.map((r) => r.outcome)),
          new Set(["succeeded", "denied", "failed", "approval_requested"]),
        );
      } finally {
        linear.restore();
      }
    }
  },
);
