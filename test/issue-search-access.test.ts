// Failures: someone who can't link or file an issue searches Linear; a refused
// search asks Linear or tells a match from no match; a shared member sees more
// than the project's team; the people who can link an issue lose the search.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { authenticateCustomer } from "../src/customer-access.ts";
import type { CustomerAccess } from "../src/customer-access.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";

test(
  "only people who can link an issue can search Linear",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("issue-search-access");
    t.after(() => f.close());
    const owner = "user_owner",
      outsider = "user_outsider";
    const company = (
      await f.call(owner, "/workspaces", "POST", { name: "Fieldwork" })
    ).data.owner as string;

    // Each workspace has one finding, and two teams with a matching issue.
    const workspace = async (key: string) => {
      const insert = async (kind: string, data: object) => {
        const id = randomUUID();
        await f.pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
          [key, kind, id, { id, ...data }],
        );
        return id;
      };
      const project = await insert("project", { name: "Checkout" });
      const finding = await insert("finding", {
        projectId: project,
        status: "confirmed",
        severity: "high",
        title: "Checkout",
        runId: randomUUID(),
        createdAt: new Date().toISOString(),
      });
      return { project, finding };
    };
    const shared = await workspace(company);
    const personal = await workspace(`clerk:${owner}`);
    const transport = globalThis.fetch;
    t.after(() => (globalThis.fetch = transport));
    const connect = (key: string) =>
      installLinearFixture({ owner: key, pool: f.pool });
    await connect(company);
    // The last one installed answers for both workspaces.
    const linear = await connect(`clerk:${owner}`);
    const both = [linear.existing, linear.privateIssue];

    let asked = 0;
    const provider = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const { hostname } = new URL(
        input instanceof Request ? input.url : input,
      );
      if (hostname === "api.linear.app") asked++;
      return provider(input, init);
    };

    type Caller = { user: string; owner?: string; access?: CustomerAccess };
    const searches = (finding: string) => [
      (who: Caller, query: string) =>
        f.call(
          who.user,
          `/integrations/linear/issues?query=${query}`,
          "GET",
          undefined,
          who.owner,
          who.access,
        ),
      (who: Caller, query: string) =>
        f.call(
          who.user,
          `/findings/${finding}/linear/search`,
          "POST",
          { query },
          who.owner,
          who.access,
        ),
    ];
    const finds = async (
      search: ReturnType<typeof searches>[number],
      who: Caller,
      expected: {
        id: string;
        identifier: string;
        title: string;
        url: string;
      }[],
    ) => {
      const { status, data } = await search(who, "Checkout");
      assert.equal(status, 200, JSON.stringify(data));
      // Only what someone needs to choose an issue.
      assert.deepEqual(
        data,
        expected.map(({ id, identifier, title, url }) => ({
          id,
          identifier,
          title,
          url,
        })),
      );
    };
    const refused = async (finding: string, who: Caller, status = 403) => {
      asked = 0;
      for (const search of searches(finding)) {
        const match = await search(who, "Checkout"),
          none = await search(who, "Nothing-like-this");
        assert.equal(match.status, status, JSON.stringify(match.data));
        const { requestId: _, ...text } = match.data;
        const { requestId: __, ...other } = none.data;
        assert.deepEqual([none.status, other], [match.status, text]);
      }
      assert.equal(asked, 0, "A refused search must not reach Linear");
    };

    const join = async (role: string) => {
      const user = `user_${role}`;
      const { data } = await f.call(
        owner,
        "/workspace/invitations",
        "POST",
        { email: `${user}@example.test`, role },
        company,
      );
      const joined = await f.call(
        user,
        "/workspace/invitations/accept",
        "POST",
        { token: data.token },
      );
      assert.equal(joined.status, 200);
      return user;
    };
    for (const role of ["admin", "operator"])
      await t.test(`a company ${role} can search`, async () => {
        const who = { user: await join(role), owner: company };
        for (const search of searches(shared.finding))
          await finds(search, who, both);
      });
    for (const role of ["viewer", "billing"])
      await t.test(`a company ${role} can't search`, async () =>
        refused(shared.finding, { user: await join(role), owner: company }),
      );
    await t.test("someone outside the company can't search", () =>
      refused(shared.finding, { user: outsider, owner: company }),
    );

    const token = async (role: string, scopes: string[]) => {
      const account = await f.call(
        owner,
        "/workspace/service-accounts",
        "POST",
        { name: `${role} ${scopes}`, role },
        company,
      );
      const { data } = await f.call(
        owner,
        `/workspace/service-accounts/${account.data.id}/tokens`,
        "POST",
        { name: "Agent", scopes, expiresInDays: 1 },
        company,
      );
      return authenticateCustomer(
        new Request("http://localhost:3100/api/v1/state", {
          headers: { authorization: `Bearer ${data.token}` },
        }),
      );
    };
    await t.test(
      "a company agent needs a role and token that can link",
      async () => {
        const agent = async (role: string, scopes: string[]) => ({
          user: owner,
          owner: company,
          access: await token(role, scopes),
        });
        const linker = await agent("operator", ["read", "write"]);
        for (const search of searches(shared.finding))
          await finds(search, linker, both);
        await refused(shared.finding, await agent("operator", ["read"]));
        await refused(shared.finding, await agent("viewer", ["read"]));
      },
    );

    const own = (user: string, scopes: string[]): CustomerAccess => ({
      owner: `clerk:${user}`,
      id: randomUUID(),
      scopes,
      kind: "token",
    });
    await t.test("a personal agent needs a token that can link", async () => {
      for (const search of searches(personal.finding))
        await finds(
          search,
          { user: owner, access: own(owner, ["read", "write"]) },
          both,
        );
      await refused(personal.finding, {
        user: owner,
        access: own(owner, ["read"]),
      });
    });
    await t.test("a personal owner can search", async () => {
      for (const search of searches(personal.finding))
        await finds(search, { user: owner }, both);
    });
    await t.test(
      "a findings queue member searches the project's team only",
      async () => {
        const [, search] = searches(personal.finding);
        const member = { user: "user_member" };
        const elsewhere = await search!(member, "Checkout");
        assert.equal(elsewhere.status, 404);
        await f.pool.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,'user_member','member@example.test','member')",
          [`clerk:${owner}`],
        );
        const saved = await f.call(
          owner,
          `/projects/${personal.project}/linear`,
          "PUT",
          { teamId: linear.team.id },
        );
        assert.equal(saved.status, 200, JSON.stringify(saved.data));
        await finds(search!, member, [linear.existing]);
      },
    );
    await t.test("someone outside a personal queue finds nothing", async () => {
      const [general, search] = searches(personal.finding);
      asked = 0;
      const missing = searches(randomUUID())[1]!;
      const hidden = await search!({ user: outsider }, "Checkout");
      const unknown = await missing({ user: outsider }, "Checkout");
      assert.equal(hidden.status, 404);
      assert.equal(unknown.status, 404);
      assert.equal(hidden.data.error, unknown.data.error);
      // Their own workspace has no Linear connection.
      const own = await general!({ user: outsider }, "Checkout");
      assert.equal(own.status, 409, JSON.stringify(own.data));
      assert.equal(asked, 0);
    });
    // Linking follows each project's issue settings, so searching does too.
    const team = [linear.existing];
    const choose = async (project: string, workspace?: string) => {
      const path = `/projects/${project}/issue-tracking`;
      const { data } = await f.call(
        owner,
        "/issue-tracking/destinations?tracker=linear",
        "GET",
        undefined,
        workspace,
      );
      const { destination, connection } = data[0];
      assert.equal(destination, linear.team.id);
      const saved = await f.call(
        owner,
        path,
        "PUT",
        {
          revision: null,
          tracker: "linear",
          destination,
          connection,
          mode: "manual",
        },
        workspace,
      );
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
      return saved.data.revision as string;
    };
    const agentTools = async (access: CustomerAccess) => {
      const results = [];
      for (const args of [
        {
          method: "GET",
          path: "/integrations/linear/issues",
          query: { query: "Checkout" },
        },
        {
          method: "POST",
          path: `/findings/${personal.finding}/linear/search`,
          body: { query: "Checkout" },
          idempotencyKey: randomUUID(),
        },
      ]) {
        const { content } = await callCustomerTool("lux_call", args, access);
        assert(content[0]!.type === "text");
        const { status, result } = JSON.parse(content[0]!.text);
        results.push(
          status === 200 ? result.map(({ id }: { id: string }) => id) : status,
        );
      }
      return results;
    };
    await t.test(
      "an agent searches only for projects where it may link",
      async () => {
        const access = own(owner, ["read", "write"]);
        const reader = { ...access, scopes: ["read"] };
        await f.pool.query(
          "INSERT INTO lux_customer_tokens(id,owner,name,scopes,token_hash,expires_at) VALUES($1,$2,'Agent',$3,$1::uuid::text,now()+interval '1 day')",
          [access.id, access.owner, access.scopes],
        );
        // Agent tools never link in a project without saved settings.
        asked = 0;
        assert.deepEqual(await agentTools(access), [403, 403]);
        const revision = await choose(personal.project);
        assert.deepEqual(await agentTools(access), [403, 403]);
        await refused(personal.finding, { user: owner, access });
        const allow = (allowed: boolean) =>
          f.call(owner, `/projects/${personal.project}/issue-access`, "PUT", {
            accessId: access.id,
            revision,
            allowed,
          });
        assert.equal((await allow(true)).status, 200);
        const id = linear.existing.id;
        assert.deepEqual(await agentTools(access), [[id], [id]]);
        assert.deepEqual(await agentTools(reader), [403, 403]);
        for (const search of searches(personal.finding))
          await finds(search, { user: owner, access }, team);
        // Another project files in another team. The agent has no part in it.
        const other = await workspace(`clerk:${owner}`);
        await choose(other.project);
        await f.pool.query(
          "UPDATE lux_issue_routes SET destination=$1 WHERE project_id=$2",
          [linear.otherTeam.id, other.project],
        );
        Object.assign(linear.otherTeam, { private: true });
        await finds(searches(other.finding)[0]!, { user: owner }, both);
        assert.deepEqual(await agentTools(access), [[id], [id]]);
        await finds(searches(other.finding)[0]!, { user: owner, access }, team);
        await f.pool.query("DELETE FROM lux_issue_routes WHERE project_id=$1", [
          other.project,
        ]);
        await f.pool.query(
          "UPDATE lux_records SET owner=owner||':gone' WHERE id=ANY($1)",
          [[other.project, other.finding]],
        );
        assert.equal((await allow(false)).status, 200);
        assert.deepEqual(await agentTools(access), [403, 403]);
      },
    );
    await t.test(
      "people search only the teams their projects use",
      async () => {
        for (const search of searches(personal.finding))
          await finds(search, { user: owner }, team);
        const [general] = searches(shared.finding);
        const admin = { user: "user_admin", owner: company };
        await finds(general!, admin, both);
        await choose(shared.project, company);
        for (const user of ["user_admin", "user_operator"])
          for (const search of searches(shared.finding))
            await finds(search, { user, owner: company }, team);
        await refused(shared.finding, { user: "user_viewer", owner: company });
        // Linking refuses a team that is no longer private.
        Object.assign(linear.team, { private: false });
        const [all, byFinding] = searches(personal.finding);
        await finds(all!, { user: owner }, []);
        assert.equal(
          (await byFinding!({ user: owner }, "Checkout")).status,
          409,
        );
        Object.assign(linear.team, { private: true });
      },
    );
    await t.test("a company policy on linking covers searching", async () => {
      const policy = (
        await f.call(owner, "/workspace/policy", "GET", undefined, company)
      ).data;
      const changed = await f.call(
        owner,
        "/workspace/policy",
        "PUT",
        { expectedRevision: policy.revision, exportRoles: ["admin"] },
        company,
      );
      assert.equal(changed.status, 200, JSON.stringify(changed.data));
      await refused(shared.finding, { user: "user_operator", owner: company });
      for (const search of searches(shared.finding))
        await finds(search, { user: "user_admin", owner: company }, team);
    });
  },
);
