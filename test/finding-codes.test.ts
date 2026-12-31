// Every finding has a short code (NOR-12) and every workspace a short name
// (northwind), so addresses can be short. Failures checked:
// 1. Findings saved before the migration stay unnumbered, are not numbered
//    oldest first, or lose or change anything else.
// 2. Simultaneous findings share or skip a number, or a deleted finding's
//    number returns.
// 3. The version of Lux before this change stops numbering during a release.
// 4. Two workspaces get the same name, or one takes a public path's name.
// 5. An unusual name breaks creation, or a personal one shows who owns it.
// 6. A renamed workspace loses its old name or changes its finding codes.
// 7. A code opens another workspace's finding, or tells an outsider that the
//    finding exists. Saved links with the finding's ID stop working.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import { contentPages } from "../app/content-pages.ts";
import { migrate } from "../scripts/migrate.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { failure, hostedAPI } from "../src/hosted-api.ts";
import { migrationDatabase, PostgresStore } from "../src/postgres.ts";

const MIGRATION = 91;
const url = process.env.LUX_TEST_DATABASE_URL;
const options = { skip: !url };
const migrations = new URL("../migrations/", import.meta.url);

async function schema(t: TestContext) {
  assert.match(new URL(url!).pathname, /^\/lux_test_[a-z0-9_]+$/);
  const name = `codes_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  await admin.query(`CREATE SCHEMA ${name}`);
  const pool = new Pool({
    connectionString: url,
    options: `-c search_path=${name}`,
    max: 10,
  });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${name} CASCADE`);
    await admin.end();
  });
  return pool;
}
const findingData = (createdAt: string, title = "Bank check drops it") => ({
  id: randomUUID(),
  createdAt,
  title,
  status: "confirmed",
  projectId: randomUUID(),
  runId: randomUUID(),
  evidenceIds: [],
});
// What every version of Lux before this change runs to save a finding.
async function save(pool: Pool, owner: string, data = findingData("2026")) {
  await pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
    [owner, data.id, data],
  );
  return data.id;
}
const workspace = async (pool: Pool, name: string) => {
  const owner = `workspace:${randomUUID()}`;
  await pool.query(
    "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,$2,'clerk:user_a')",
    [owner, name],
  );
  return owner;
};
const slug = async (pool: Pool, owner: string) =>
  (await pool.query("SELECT lux_workspace_slug($1) AS slug", [owner])).rows[0]
    .slug as string;
const codes = async (pool: Pool, owner: string) =>
  (
    await pool.query(
      "SELECT data->>'code' AS code FROM lux_records WHERE owner=$1 AND kind='finding' ORDER BY data->>'createdAt',sequence",
      [owner],
    )
  ).rows.map((row) => row.code as string);

test("saved findings are numbered oldest first", options, async (t) => {
  const pool = await schema(t);
  const files = (await readdir(migrations))
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of files.slice(0, MIGRATION - 1))
    await pool.query(await readFile(new URL(file, migrations), "utf8"));
  const company = await workspace(pool, "Northwind");
  const twin = await workspace(pool, "NORTHWIND");
  const personal = "clerk:user_someone";
  // Saved out of order, so the order of saving alone gives another answer.
  for (const month of ["03", "01", "02"]) {
    await save(pool, company, findingData(`2026-${month}-01T00:00:00.000Z`));
    await save(pool, personal, findingData(`2026-${month}-01T00:00:00.000Z`));
  }
  const read = async () =>
    (
      await pool.query(
        "SELECT owner,id,data,sequence FROM lux_records ORDER BY sequence",
      )
    ).rows;
  const before = await read();
  const revision = async () =>
    Number(
      (
        await pool.query(
          "SELECT revision FROM lux_state_revisions WHERE owner=$1",
          [company],
        )
      ).rows[0].revision,
    );
  const revisionBefore = await revision();

  await migrate(pool);
  assert.deepEqual(await codes(pool, company), ["NOR-1", "NOR-2", "NOR-3"]);
  assert.deepEqual(await codes(pool, personal), ["PER-1", "PER-2", "PER-3"]);
  const after = await read();
  assert.deepEqual(
    after.map((row) => {
      const { code, ...data } = row.data;
      assert.match(code, /^(NOR|PER)-[123]$/);
      return { ...row, data };
    }),
    before,
  );
  assert.equal(await revision(), revisionBefore + 1);
  assert.equal(await slug(pool, company), "northwind");
  assert.equal(await slug(pool, twin), "northwind-2");

  const file = files.find((name) => name.startsWith(`0${MIGRATION}`))!;
  await pool.query(await readFile(new URL(file, migrations), "utf8"));
  assert.deepEqual(await read(), after, "Applying it twice changes nothing");
  await save(pool, company);
  assert.equal((await codes(pool, company)).length, 4);
  assert((await codes(pool, company)).includes("NOR-4"));
});

test("simultaneous findings get consecutive codes", options, async (t) => {
  const pool = await schema(t);
  await migrate(pool);
  const [a, b] = [
    await workspace(pool, "Northwind"),
    await workspace(pool, "Northwind"),
  ];
  await Promise.all(
    Array.from({ length: 60 }, (_, index) => save(pool, index % 2 ? a : b)),
  );
  const expected = Array.from({ length: 30 }, (_, index) => `NOR-${index + 1}`);
  const byNumber = (list: string[]) =>
    list.sort((x, y) => Number(x.slice(4)) - Number(y.slice(4)));
  for (const owner of [a, b])
    assert.deepEqual(byNumber(await codes(pool, owner)), expected);

  // A finding that was not saved uses no number, and a deleted one keeps it.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const data = findingData("2026");
    await client.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
      [a, data.id, data],
    );
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }
  await pool.query(
    "DELETE FROM lux_records WHERE owner=$1 AND data->>'code'='NOR-30'",
    [a],
  );
  await save(pool, a);
  const next = byNumber(await codes(pool, a));
  assert.deepEqual(next.slice(-2), ["NOR-29", "NOR-31"]);
});

test("every workspace name gives a usable short name", options, async (t) => {
  const pool = await schema(t);
  await migrate(pool);
  for (const [name, expected, key] of [
    ["Acme, Inc.", "acme-inc", "ACM"],
    ["ACME (Inc)", "acme-inc-2", "ACM"],
    ["  Café Łódź  ", "cafe-lodz", "CAF"],
    ["Ben's Team", "bens-team", "BEN"],
    ["X", "x-team", "LUX"],
    ["3M", "3m", "LUX"],
    ["HP", "hp", "HP"],
    ["Assembly", "assembly", "AS"],
    ["Pricing", "pricing-2", "PRI"],
    ["API", "api-2", "API"],
    ["a".repeat(100), "a".repeat(30), "AAA"],
    ["日本語", /^team-[0-9a-f]{6}$/, "LUX"],
    ["!!!", /^team-[0-9a-f]{6}$/, "LUX"],
    ["jane@acme.test", /^team-[0-9a-f]{6}$/, "JAN"],
  ] as const) {
    const owner = await workspace(pool, name);
    const actual = await slug(pool, owner);
    if (typeof expected === "string") assert.equal(actual, expected, name);
    else assert.match(actual, expected, name);
    await save(pool, owner);
    assert.deepEqual(await codes(pool, owner), [`${key}-1`], name);
  }
  const together = await Promise.all(
    Array.from({ length: 8 }, async () =>
      slug(pool, await workspace(pool, "Busy")),
    ),
  );
  assert.equal(new Set(together).size, 8);

  const personal = "clerk:user_JaneDoe";
  const both = await Promise.all([slug(pool, personal), slug(pool, personal)]);
  assert.equal(both[0], both[1]);
  assert.match(both[0], /^personal-[0-9a-f]{6}$/);

  // Renaming adds a name. The old one stays with this workspace for good.
  const renamed = await workspace(pool, "Fieldwork");
  await save(pool, renamed);
  const rename = (name: string) =>
    pool.query("UPDATE lux_workspaces SET name=$2 WHERE owner=$1", [
      renamed,
      name,
    ]);
  await rename("Meadow");
  assert.equal(await slug(pool, renamed), "meadow");
  await save(pool, renamed);
  assert.deepEqual(await codes(pool, renamed), ["FIE-1", "FIE-2"]);
  assert.equal(
    await slug(pool, await workspace(pool, "Fieldwork")),
    "fieldwork-2",
  );
  await rename("Fieldwork");
  assert.equal(await slug(pool, renamed), "fieldwork");
});

test(
  "reserving results keeps a workspace that already has the address",
  options,
  async (t) => {
    const pool = await schema(t);
    const files = (await readdir(migrations))
      .filter((file) => file.endsWith(".sql"))
      .sort();
    for (const file of files.slice(0, 94))
      await pool.query(await readFile(new URL(file, migrations), "utf8"));
    const company = await workspace(pool, "Results");
    assert.equal(await slug(pool, company), "results");
    const notices: string[] = [];
    const client = await pool.connect();
    client.on("notice", (notice) => notices.push(notice.message ?? ""));
    client.release();
    await migrate(pool);
    assert.equal(await slug(pool, company), "results");
    assert(notices.includes("Workspaces using newly reserved addresses: 1"));
    assert.equal(
      await slug(pool, await workspace(pool, "Results")),
      "results-2",
    );
  },
);

test("no workspace can take a path Lux uses", options, async (t) => {
  const pool = await schema(t);
  await migrate(pool);
  const app = new URL("../app/", import.meta.url);
  const folders = async (directory: URL) =>
    (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  // Node cannot import a .tsx file, so read the page list from its source.
  const links = await readFile(new URL("public-links.tsx", app), "utf8");
  const list = links.match(/publicPages = \{([^}]*)\}/)?.[1] || "";
  const templatePages = [...list.matchAll(/^\s*"?([\w-]+)"?:/gm)].map(
    (match) => match[1]!,
  );
  assert(templatePages.includes("privacy"), "The public page list moved");
  // The build adds folders to public/ that Git ignores, so a checkout that has
  // not been built lacks them.
  const ignored = await readFile(
    new URL("../.gitignore", import.meta.url),
    "utf8",
  );
  const builtFolders = [...ignored.matchAll(/^public\/([\w-]+)\/$/gm)].map(
    (match) => match[1]!,
  );
  assert(builtFolders.includes("design-thumbnails"));
  const pages = [
    ...(await folders(app)),
    ...(await folders(new URL("(public)/", app))),
    ...templatePages,
    ...Object.keys(contentPages).map((path) => path.split("/")[0]!),
  ].filter((name) => /^[a-z0-9-]+$/.test(name));
  const { workspaceRewrite } = await import("../src/page-address.ts");
  for (const name of pages)
    assert.equal(workspaceRewrite("/" + name), undefined, name);
  const paths = new Set([
    ...pages,
    ...(await folders(new URL("../public/", import.meta.url))),
    ...builtFolders,
    ..."results docs guides blog changelog status security help contact".split(
      " ",
    ),
    // The words the app's own pages use.
    ..."home agents runs findings reviews checks usage feed".split(" "),
    ..."agent run finding check logs workspace new-workspace".split(" "),
  ]);
  // Route groups and file names cannot be a workspace's name.
  const names = [...paths].filter((path) => /^[a-z0-9-]+$/.test(path));
  assert(names.includes("sign-in") && names.includes("guides"));
  const open = (
    await pool.query(
      "SELECT name FROM unnest($1::text[]) name WHERE NOT lux_reserved_slug(name)",
      [names],
    )
  ).rows.map((row) => row.name);
  assert.deepEqual(open, [], "Add these to lux_reserved_slug in a migration");
});

test("a code opens only a finding the person may read", options, async (t) => {
  const pool = await schema(t);
  await migrate(pool);
  process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
  process.env.APP_ORIGIN = "https://lux.test";
  // Workspace membership is read through the shared pool.
  const shared = new URL(url!);
  const { rows } = await pool.query("SELECT current_schema() AS name");
  shared.searchParams.set("options", `-c search_path=${rows[0].name}`);
  process.env.DATABASE_URL = shared.toString();

  const [alice, viewer, outsider] = ["alice", "viewer", "outsider"].map(
    (name) => `clerk:user_${name}`,
  ) as [string, string, string];
  const [company, other] = [
    await workspace(pool, "Northwind"),
    await workspace(pool, "Northwind"),
  ];
  for (const [owner, actor, role] of [
    [company, alice, "admin"],
    [company, viewer, "viewer"],
    [other, outsider, "admin"],
  ])
    await pool.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,$4)",
      [randomUUID(), owner, actor, role],
    );
  const [first] = [await save(pool, company), await save(pool, company)];
  const elsewhere = await save(pool, other);
  const mine = await save(pool, alice);

  const get = async (actor: string, path: string, owner?: string) => {
    const response = await hostedAPI(
      new Request(`https://lux.test/api${path}`, {
        headers: owner ? { "x-lux-workspace": owner } : {},
      }),
      actor,
      undefined,
      new PostgresStore(actor, pool),
    ).catch(failure);
    return { status: response.status, body: await response.json() };
  };
  for (const actor of [alice, viewer])
    for (const id of ["NOR-1", "nor-1", first]) {
      const read = await get(actor, `/findings/${id}/queue`, company);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.finding.id, first);
      assert.equal(read.body.finding.code, "NOR-1");
    }
  // The same code names a different finding in each workspace.
  const theirs = await get(outsider, "/findings/NOR-1/queue", other);
  assert.equal(theirs.body.finding.id, elsewhere);
  // NOR-2 exists only in the first workspace and NOR-99 in neither.
  const hidden = await get(outsider, "/findings/NOR-2/queue", other);
  const missing = await get(outsider, "/findings/NOR-99/queue", other);
  assert.equal(hidden.status, 404);
  assert.deepEqual(hidden, missing);
  assert.equal(
    (await get(outsider, "/findings/NOR-1/queue", company)).status,
    403,
  );
  assert.deepEqual(
    await get(outsider, "/findings/NOR-1/queue", company),
    await get(outsider, "/findings/NOR-99/queue", company),
  );
  // Naming the other workspace in the query is not a way in either.
  assert.deepEqual(
    await get(
      outsider,
      `/findings/NOR-2/queue?workspaceOwner=${company}`,
      other,
    ),
    missing,
  );

  // A personal finding: its owner, a person invited to its queue, a stranger.
  assert.equal(
    (await get(alice, "/findings/PER-1/queue")).body.finding.id,
    mine,
  );
  const sharedPath = `/findings/PER-1/queue?workspaceOwner=${alice}`;
  const refused = await get(viewer, sharedPath);
  assert.equal(refused.status, 404);
  assert.deepEqual(
    refused,
    await get(viewer, sharedPath.replace("PER-1", "PER-9")),
  );
  await pool.query(
    "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,'user_viewer','viewer@example.test','member')",
    [alice],
  );
  assert.equal((await get(viewer, sharedPath)).body.finding.id, mine);

  // Agents can use the code in the same place, and only there.
  const access = { id: "local", owner: alice, scopes: ["read"] };
  const tool = (name: string, id: string) =>
    callCustomerTool(name, { id }, access, undefined, (request, owner) =>
      hostedAPI(request, owner, undefined, new PostgresStore(owner, pool)),
    );
  assert.match(
    JSON.stringify(await tool("lux_get_findings_by_id_queue", "PER-1")),
    new RegExp(mine),
  );
  assert(
    (await tool("lux_get_findings_by_id_activity", "PER-1")).isError,
    "Other finding tools take the ID",
  );

  // The workspace list carries the short names that addresses will use.
  await pool.query("UPDATE lux_workspaces SET name='Meadow' WHERE owner=$1", [
    company,
  ]);
  const { workspaces } = (await get(viewer, "/workspaces")).body;
  assert.equal(workspaces.length, 2);
  assert.match(workspaces[0].slug, /^personal-/);
  assert.deepEqual(workspaces[0].formerSlugs, []);
  assert.equal(workspaces[1].slug, "meadow");
  assert.deepEqual(workspaces[1].formerSlugs, ["northwind"]);

  // Saving a finding returns its code, and nothing can change it later.
  const store = new PostgresStore(company, pool);
  const project = await store.insert(
    "project",
    projectSchema.parse({ name: "Store", origin: "https://store.test" }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, name: "Checkout" }),
  );
  const run = await store.insert("run", {
    agentId: agent.id,
    snapshot: { project, agent },
    state: "completed",
    phase: "explore",
    verifierSessionIds: [],
    actions: 0,
    deadline: Date.now() + 60_000,
    cleanPasses: 0,
    discoveryVersion: 1,
  });
  const created = await store.insert("finding", {
    runId: run.id,
    projectId: project.id,
    title: "Bank check drops the discount",
    severity: "medium",
    surface: "/checkout",
    expected: "The discount stays",
    basis: "The cart showed it",
    actual: "The discount is gone",
    steps: "Pay by bank",
    evidenceIds: [],
    status: "suspected",
    fingerprint: "bank-check",
  });
  assert.equal(created.code, "NOR-3");
  const updated = await store.update("finding", created.id, {
    code: "NOR-7",
    note: "Seen on phones",
  });
  assert.equal(updated.code, "NOR-3");
  assert.equal(updated.note, "Seen on phones");
  assert.deepEqual(await store.get("finding", created.id), updated);
});

test(
  "page numbers survive concurrent saves and deletions in each workspace",
  options,
  async (t) => {
    const pool = await schema(t);
    const files = (await readdir(migrations))
      .filter((file) => file.endsWith(".sql"))
      .sort();
    const index = files.findIndex((file) => file.endsWith("_page_numbers.sql"));
    assert.ok(index > 0);
    for (const file of files.slice(0, index))
      await pool.query(await readFile(new URL(file, migrations), "utf8"));
    const insert = async (owner: string, kind: string, createdAt = "2026") => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { createdAt }],
      );
      return id;
    };
    const later = await insert("one", "run", "2025");
    const first = await insert("one", "run", "2024");
    // Write on a second connection while the first is filling the indexes.
    const source = await readFile(new URL(files[index]!, migrations), "utf8");
    const lock = source.indexOf("DO $lock_pages$");
    assert.ok(lock > 0);
    const removed = await insert("two", "project");
    const migration = await pool.connect();
    try {
      await migration.query(source.slice(0, lock));
      await pool.query("DELETE FROM lux_records WHERE id=$1", [removed]);
      const duringScan = await insert("one", "agent");
      const locked = source.indexOf("DELETE FROM lux_page_numbers n", lock);
      assert.ok(locked > lock);
      await migration.query(source.slice(lock, locked));
      const writer = await pool.connect();
      try {
        await writer.query("BEGIN");
        await writer.query("SET LOCAL lock_timeout='150ms'");
        await assert.rejects(
          writer.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES('one','agent',gen_random_uuid(),'{}')",
          ),
          { code: "55P03" },
        );
      } finally {
        await writer.query("ROLLBACK");
        writer.release();
      }
      await migration.query(source.slice(locked));
      assert.deepEqual(
        (
          await pool.query("SELECT number FROM lux_page_numbers WHERE id=$1", [
            duringScan,
          ])
        ).rows,
        [{ number: 1 }],
      );
    } finally {
      migration.release(true);
    }
    assert.equal(
      (
        await pool.query("SELECT id FROM lux_page_numbers WHERE id=$1", [
          removed,
        ])
      ).rowCount,
      0,
    );
    const pages = async () =>
      (
        await pool.query(
          "SELECT id,number FROM lux_page_numbers WHERE owner='one' AND kind='run' ORDER BY number",
        )
      ).rows;
    assert.deepEqual(await pages(), [
      { id: first, number: 1 },
      { id: later, number: 2 },
    ]);
    await pool.query("DELETE FROM lux_records WHERE id=$1", [later]);
    await Promise.all(Array.from({ length: 5 }, () => insert("one", "run")));
    assert.deepEqual(
      (await pages()).map((row) => row.number),
      [1, 3, 4, 5, 6, 7],
    );
    await insert("two", "run");
    await insert("one", "project");
    const project = await insert("two", "project");
    const writers = await Promise.all([pool.connect(), pool.connect()]);
    try {
      await Promise.all(
        writers.map(async (client) => {
          await client.query("BEGIN");
          await client.query(
            "INSERT INTO lux_records(owner,kind,id,data) SELECT 'one','agent',gen_random_uuid(),'{}' FROM generate_series(1,10)",
          );
          await client.query("COMMIT");
        }),
      );
    } finally {
      for (const client of writers) client.release(true);
    }
    const agents = (
      await pool.query(
        "SELECT id,number FROM lux_page_numbers WHERE owner='one' AND kind='agent' ORDER BY number",
      )
    ).rows;
    assert.deepEqual(
      agents.map((row) => row.number),
      Array.from({ length: 21 }, (_, i) => i + 1),
    );
    assert.equal(
      (
        await pool.query("SELECT number FROM lux_page_numbers WHERE id=$1", [
          project,
        ])
      ).rows[0].number,
      2,
    );
    const deleting = [agents[1].id, project];
    assert.equal(
      (
        await pool.query("DELETE FROM lux_records WHERE id=ANY($1::uuid[])", [
          deleting,
        ])
      ).rowCount,
      2,
    );
    assert.equal(
      (
        await pool.query(
          "SELECT id FROM lux_page_numbers WHERE id=ANY($1::uuid[])",
          [deleting],
        )
      ).rowCount,
      0,
    );
    assert.equal(
      (await pool.query("SELECT * FROM lux_page_numbers WHERE number=1"))
        .rowCount,
      4,
    );
    await pool.query(
      "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES('one',1,'fixture',1,'unused')",
    );
    await pool.query(
      "INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id) VALUES(gen_random_uuid(),'one',1,1,'a/b',gen_random_uuid())",
    );
    await pool.query(
      "INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin) SELECT gen_random_uuid(),owner,id,'a/b',1,'a','https://example.org' FROM lux_deployment_rules",
    );
    assert.equal(
      (
        await pool.query(
          "SELECT number FROM lux_page_numbers WHERE kind='check'",
        )
      ).rows[0].number,
      1,
    );
    await pool.query("UPDATE lux_preview_checks SET owner='two'");
    assert.deepEqual(
      (
        await pool.query(
          "SELECT owner,number FROM lux_page_numbers WHERE kind='check'",
        )
      ).rows,
      [{ owner: "two", number: 1 }],
    );
    await pool.query("DELETE FROM lux_deployment_rules");
    assert.equal(
      (
        await pool.query(
          "SELECT number FROM lux_page_numbers WHERE kind='check'",
        )
      ).rowCount,
      0,
    );
  },
);

async function numberedWorkspace(t: TestContext) {
  const pool = await schema(t);
  for (const file of (await readdir(migrations))
    .filter((name) => name.endsWith(".sql"))
    .sort())
    await pool.query(await readFile(new URL(file, migrations), "utf8"));
  return pool;
}

test(
  "moving a page removes its old address and assigns a number in the destination",
  options,
  async (t) => {
    const pool = await numberedWorkspace(t);
    const id = randomUUID();
    await pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES('a','run',$1,'{}'),('b','run',gen_random_uuid(),'{}')",
      [id],
    );
    await pool.query("UPDATE lux_records SET owner='b' WHERE id=$1", [id]);
    const lookup = async () =>
      (
        await pool.query(
          "SELECT owner,kind,number FROM lux_page_numbers WHERE id=$1",
          [id],
        )
      ).rows;
    assert.deepEqual(await lookup(), [{ owner: "b", kind: "run", number: 2 }]);
    await pool.query("UPDATE lux_records SET kind='agent' WHERE id=$1", [id]);
    assert.deepEqual(await lookup(), [
      { owner: "b", kind: "agent", number: 1 },
    ]);
    await pool.query("UPDATE lux_records SET owner=owner WHERE id=$1", [id]);
    assert.deepEqual(await lookup(), [
      { owner: "b", kind: "agent", number: 1 },
    ]);
  },
);

test(
  "opposite creation orders and a burst of runs finish without losing a number",
  options,
  async (t) => {
    const pool = await numberedWorkspace(t);
    const create = async (first: string, second: string) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const add = async (kind: string) =>
          client.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES('one',$1,gen_random_uuid(),'{}')",
            [kind],
          );
        await add(first);
        await client.query("SELECT pg_sleep(0.1)");
        await add(second);
        await client.query("COMMIT");
      } finally {
        client.release(true);
      }
    };
    await Promise.all([create("project", "agent"), create("agent", "project")]);
    await Promise.all(
      Array.from({ length: 10 }, () =>
        pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) SELECT 'one','run',gen_random_uuid(),'{}' FROM generate_series(1,100)",
        ),
      ),
    );
    for (const [kind, count] of [
      ["run", 1000],
      ["project", 2],
      ["agent", 2],
    ] as const) {
      const numbers = await pool.query(
        "SELECT number FROM lux_page_numbers WHERE owner='one' AND kind=$1 ORDER BY number",
        [kind],
      );
      assert.deepEqual(
        numbers.rows.map((r) => r.number),
        Array.from({ length: count }, (_, i) => i + 1),
      );
    }
  },
);

test(
  "closing an account retains its numbers and never reuses an old link",
  options,
  async (t) => {
    const pool = await numberedWorkspace(t);
    const add = () =>
      pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('one','run',gen_random_uuid(),'{}')",
      );
    await add();
    await pool.query(
      "INSERT INTO lux_openai_keys(owner,deleted_at) VALUES('one',now())",
    );
    assert.equal(
      (
        await pool.query(
          "SELECT number FROM lux_page_numbers WHERE owner='one'",
        )
      ).rows[0].number,
      1,
    );
    await pool.query("DELETE FROM lux_records WHERE owner='one'");
    await add();
    assert.equal(
      (
        await pool.query(
          "SELECT number FROM lux_page_numbers WHERE owner='one'",
        )
      ).rows[0].number,
      2,
    );
  },
);

async function deploymentRule(pool: Pool, owner: string) {
  const rule = randomUUID();
  await pool.query(
    "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,1,'fixture',1,'unused')",
    [owner],
  );
  await pool.query(
    "INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id) VALUES($1,$2,1,1,'a/b',gen_random_uuid())",
    [rule, owner],
  );
  return rule;
}

test(
  "closing an account can remove a deployment rule while a preview arrives",
  options,
  async (t) => {
    const pool = await numberedWorkspace(t);
    const owner = "clerk:user_deleting";
    const rule = await deploymentRule(pool, owner);
    const account = new PostgresStore(owner, pool);
    const preview = new PostgresStore(owner, pool);
    await account.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',gen_random_uuid(),'{}')",
      [owner],
    );
    const { requestAccountDeletion } = await import("../src/account-openai.ts");
    const { receivePreviewDeployment } =
      await import("../src/preview-checks.ts");
    let updated!: () => void;
    const ready = new Promise<void>((resolve) => (updated = resolve));
    const query = account.query.bind(account);
    account.query = async (sql, values) => {
      const result = await query(sql, values);
      if (
        sql.startsWith("UPDATE lux_records SET") &&
        sql.includes("kind='agent'")
      ) {
        updated();
        await query("SELECT pg_sleep(0.1)");
      }
      return result;
    };
    await Promise.all([
      requestAccountDeletion(account),
      ready.then(() =>
        receivePreviewDeployment(preview, rule, {
          repository: "a/b",
          deploymentId: 1,
          environment: "preview",
          sha: "a".repeat(40),
          url: "https://shop.example.org",
        }),
      ),
    ]);
    assert.equal(
      (await pool.query("SELECT id FROM lux_deployment_rules")).rowCount,
      0,
    );
    assert.equal(
      (await pool.query("SELECT id FROM lux_page_numbers WHERE kind='check'"))
        .rowCount,
      0,
    );
  },
);

test(
  "a new preview does not wait for a busy workspace revision",
  options,
  async (t) => {
    const pool = await numberedWorkspace(t);
    const rule = await deploymentRule(pool, "one");
    const busy = await pool.connect();
    const preview = await pool.connect();
    try {
      await busy.query("BEGIN");
      await busy.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('one','run',gen_random_uuid(),'{}')",
      );
      await preview.query("BEGIN");
      await preview.query("SET LOCAL lock_timeout='1s'");
      await preview.query(
        "INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin) VALUES(gen_random_uuid(),'one',$1,'a/b',1,'a','https://example.org')",
        [rule],
      );
      await preview.query("COMMIT");
      assert.equal(
        (
          await pool.query(
            "SELECT number FROM lux_page_numbers WHERE kind='check'",
          )
        ).rows[0].number,
        1,
      );
      await Promise.all(
        [2, 3].map((deployment) =>
          pool.query(
            "INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin) VALUES(gen_random_uuid(),'one',$1,'a/b',$2,'a','https://example.org')",
            [rule, deployment],
          ),
        ),
      );
      assert.deepEqual(
        (
          await pool.query(
            "SELECT number FROM lux_page_numbers WHERE kind='check' ORDER BY number",
          )
        ).rows.map((row) => row.number),
        [1, 2, 3],
      );
    } finally {
      await busy.query("ROLLBACK");
      busy.release(true);
      preview.release(true);
    }
  },
);

test(
  "a preview can finish writing its run while the migration takes its locks",
  options,
  async (t) => {
    const pool = await schema(t);
    const files = (await readdir(migrations))
      .filter((file) => file.endsWith(".sql"))
      .sort();
    const index = files.findIndex((file) => file.endsWith("_page_numbers.sql"));
    for (const file of files.slice(0, index))
      await pool.query(await readFile(new URL(file, migrations), "utf8"));
    const rule = await deploymentRule(pool, "one");
    await pool.query(
      "INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin) VALUES(gen_random_uuid(),'one',$1,'a/b',1,'a','https://example.org')",
      [rule],
    );
    const releaseUrl = new URL(url!);
    const name = (await pool.query("SELECT current_schema() AS name")).rows[0]
      .name;
    assert.match(name, /^codes_[a-f0-9]+$/);
    releaseUrl.searchParams.set("options", `-c search_path=${name}`);
    const previous = process.env.LUX_MIGRATION_DATABASE_URL;
    process.env.LUX_MIGRATION_DATABASE_URL = releaseUrl.href;
    const release = migrationDatabase();
    if (previous === undefined) delete process.env.LUX_MIGRATION_DATABASE_URL;
    else process.env.LUX_MIGRATION_DATABASE_URL = previous;
    t.after(() => release.end());
    const writer = await pool.connect();
    try {
      async function holdCheck() {
        await writer.query("BEGIN");
        await writer.query(
          "UPDATE lux_preview_checks SET attempts=1 WHERE rule_id=$1",
          [rule],
        );
      }
      await t.test(
        "a long write leaves the previous schema intact",
        async () => {
          await holdCheck();
          await Promise.all([
            assert.rejects(migrate(release), {
              code: "55P03",
              message:
                /could not lock records and preview checks within 5 seconds/,
            }),
            writer.query("SELECT pg_sleep(15)"),
          ]);
          await writer.query("ROLLBACK");
          assert.deepEqual(
            (
              await pool.query(
                `SELECT max(version) AS version,
              to_regclass('lux_page_numbers') AS numbers,
              to_regclass('lux_page_counters') AS counters,
              to_regproc('lux_number_page') AS trigger_function
            FROM lux_migrations`,
              )
            ).rows,
            [
              {
                version: index,
                numbers: null,
                counters: null,
                trigger_function: null,
              },
            ],
          );
        },
      );
      await holdCheck();
      await Promise.all([
        migrate(release),
        (async () => {
          await writer.query("SELECT pg_sleep(3)");
          await writer.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES('one','run',gen_random_uuid(),'{}')",
          );
          await writer.query("COMMIT");
        })(),
      ]);
      assert.deepEqual(
        (
          await pool.query(
            "SELECT kind,number FROM lux_page_numbers ORDER BY kind",
          )
        ).rows,
        [
          { kind: "check", number: 1 },
          { kind: "run", number: 1 },
        ],
      );
    } finally {
      writer.release(true);
    }
  },
);
