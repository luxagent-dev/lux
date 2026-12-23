// Real PostgreSQL and Lux's own run start and report saving; only the model
// provider is synthetic.
//
// Failures: a bug found again is saved and alerted as new, because no two
// reports use the same words; the agent never learns which bugs are known; a
// repeat uses up the run's bug limit and pushes out a new bug; behavior the
// team marked as not a bug is reported again; a wrong or foreign ID loses the
// report or links it to another project's bug; a fixed bug that comes back is
// not flagged; a wrong link cannot be corrected, or a missed one added, because
// the bugs had no second check; separating a bug hides it or claims it was
// verified; every run covers the same areas, because it cannot tell what
// earlier runs reached; it follows notes from another test or an older task;
// long notes fill its context; pull request runs change contract; an area that
// one run touched, or that has a known bug, is never looked at again.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Finding, Run } from "../src/domain.ts";
import { AgentsAPI } from "../src/provider.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import {
  parseAutonomousReport,
  saveAutonomousFindings,
} from "../src/autonomous-findings.ts";
import { reportableFinding } from "../src/bug-suggestions.ts";
import { groupFinding } from "../src/finding-history.ts";

class CapturingAPI extends AgentsAPI {
  input = "";
  access: Parameters<AgentsAPI["createVanilla"]>[6];
  constructor() {
    super("synthetic-known-bugs");
  }
  override async createVanilla(
    ...args: Parameters<AgentsAPI["createVanilla"]>
  ) {
    this.input = args[0];
    this.access = args[6];
    return {
      id: `sesn_${randomUUID()}`,
      status: "in_progress",
    } as Awaited<ReturnType<AgentsAPI["createVanilla"]>>;
  }
}

test(
  "a bug hunt knows earlier bugs and links the ones it finds again",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = `known_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url.href });
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_CSRF_SECRET: "synthetic-known-bugs-secret",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
    });
    const objects = new Map<string, Buffer>();
    const storage = createServer(async (request, response) => {
      const path = new URL(request.url!, "http://fixture").pathname;
      if (request.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        objects.set(path, Buffer.concat(chunks));
        return response.writeHead(200, { ETag: '"fixture"' }).end();
      }
      const body = objects.get(path);
      if (!body) return response.writeHead(404).end();
      return response
        .writeHead(200, { "content-length": body.length })
        .end(body);
    });
    await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
    Object.assign(process.env, {
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as { port: number }).port}`,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-fixture",
      AWS_SECRET_ACCESS_KEY: "local-fixture",
      S3_BUCKET: "lux-test",
    });
    const pool = new Pool({ connectionString: url.href });
    const store = new PostgresStore(`known:${randomUUID()}`, pool);
    try {
      await migrate(pool);
      const makeProject = (origin: string) =>
        store.insert("project", projectSchema.parse({ origin }));
      const project = await makeProject("https://shop.test");
      const other = await makeProject("https://other.test");
      const makeAgent = (projectId: string, maxFindings = 1) =>
        store.insert(
          "agent",
          agentSchema.parse({
            projectId,
            mode: "vanilla",
            model: "claude-sonnet-5-5",
            maxFindings,
          }),
        );
      const agent = await makeAgent(project.id);
      const makeRun = async (changes: Partial<Run> = {}) =>
        store.insert("run", {
          agentId: agent.id,
          snapshot: { project, agent },
          model: "claude-sonnet-5-5",
          execution: "openai_hosted",
          state: "queued",
          phase: "explore",
          actions: 0,
          verifierSessionIds: [],
          deadline: Date.now() + 600000,
          cleanPasses: 0,
          discoveryVersion: 1,
          agentReportVersion: 2,
          ...changes,
        });
      const known = async (
        title: string,
        changes: Partial<Finding> = {},
        projectId = project.id,
      ) => {
        const source = await makeRun({ state: "completed" });
        return store.insert("finding", {
          runId: source.id,
          projectId,
          status: "suspected",
          title,
          surface: "https://shop.test/",
          expected: "The filter lists matching products.",
          actual: `${title} was observed.`,
          impact: "Customers see no products.",
          steps: "Open the page.",
          suggestedFix: "Use the right value.",
          basis: "Customers see no products.",
          severity: "medium",
          verification: "Reproduced by the testing agent.",
          evidenceIds: [randomUUID()],
          fingerprint: randomUUID(),
          ...changes,
        });
      };
      const start = async (changes: Partial<Run> = {}) => {
        const api = new CapturingAPI();
        const run = await makeRun(changes);
        await reconcileVanillaRun(store, run.id, api);
        assert(api.input, "The session started");
        return api;
      };

      const first = await start();
      assert.doesNotMatch(first.input, /known bugs/i);
      assert.doesNotMatch(first.input, /earlier runs/i);

      const filter = await known("The brand filter shows nothing");
      const accepted = await known("Runs is not in the bottom bar", {
        notABugReason: "Runs opens from the Agents page.",
      });
      const foreign = await known("Another product's bug", {}, other.id);
      const second = await start();
      assert.match(second.input, /known bugs/i);
      assert(second.input.includes(filter.id));
      assert(second.input.includes("The brand filter shows nothing"));
      assert(second.input.includes("Runs opens from the Agents page."));
      assert(!second.input.includes(foreign.id));

      // What earlier runs of this test reached, newest first.
      const otherAgent = await makeAgent(project.id);
      const covered = (
        tested: string,
        notTested: string,
        changes: Partial<Run> = {},
      ) =>
        makeRun({
          state: "completed",
          coverage: { tested: [tested], notTested: [notTested] },
          ...changes,
        });
      await covered("Search", "Checkout");
      await covered("Filters", "Phone size");
      await covered("Another test's area", "x", { agentId: otherAgent.id });
      await covered("An old task's area", "x", {
        snapshot: { project, agent: { ...agent, task: "An older task." } },
      });
      const informed = await start();
      assert.match(informed.input, /earlier runs/i);
      assert(
        informed.input.indexOf("Phone size") <
          informed.input.indexOf("Checkout"),
      );
      assert.doesNotMatch(informed.input, /Another test's|old task's/);
      assert.match(informed.input, /return to areas they tested/i);
      assert.doesNotMatch(informed.input, /only when nothing else is left/i);
      assert.match(second.input, /also on these screens/i);
      const pullRequest = await start({
        pullRequest: {
          repository: "shop/web",
          number: 7,
          url: "https://github.com/shop/web/pull/7",
        } as Run["pullRequest"],
      }).catch(() => undefined);
      if (pullRequest)
        assert.doesNotMatch(pullRequest.input, /earlier runs of this test/i);
      for (let index = 0; index < 4; index++)
        await makeRun({
          state: "completed",
          coverage: {
            tested: Array.from({ length: 20 }, () => "long ".repeat(24)),
            notTested: Array.from({ length: 20 }, () => "long ".repeat(24)),
          },
        });

      // Many long reports must not fill the agent's context.
      for (let index = 0; index < 30; index++)
        await known(`Known bug ${index} ${"long ".repeat(200)}`);
      const third = await start();
      assert(
        third.input.length - first.input.length < 16000,
        `${third.input.length - first.input.length} characters`,
      );

      const save = async (
        reports: { title: string; duplicateOf: string | null }[],
      ) => {
        const run = await makeRun({ state: "running" });
        const evidence = await store.insert("evidence", {
          runId: run.id,
          phase: "explore",
          kind: "browser",
          contextId: "browser",
          action: { action: "observe" },
          observation: { url: "https://shop.test/", body: "No products" },
        });
        const answer = JSON.stringify({
          findings: reports.map((report) => ({
            ...report,
            severity: "medium",
            surface: null,
            primaryEvidenceId: evidence.id,
            impact: "Customers see no products.",
            expected: "Products are listed.",
            actual: `Seen again in other words: ${report.title}`,
            steps: "Choose a brand.",
            suggestedFix: "Send the right value.",
            evidence: "The list is empty.",
            evidenceIds: [evidence.id],
          })),
          blockers: [],
          coverage: { tested: ["Brand filter"], notTested: [] },
          blockersStoppedTesting: false,
        });
        second.access!.reportSchema!.parse(JSON.parse(answer));
        parseAutonomousReport(answer, 2);
        await saveAutonomousFindings(store, run, answer, []);
        return store.forRun("finding", run.id);
      };

      const again = await save([
        { title: "Brand search is always empty", duplicateOf: filter.id },
        { title: "Prices ignore the currency", duplicateOf: null },
        { title: "A second new bug", duplicateOf: null },
      ]);
      const repeat = again.find((f) => f.duplicateOf)!;
      assert.equal(repeat.duplicateOf, filter.id);
      assert.equal(repeat.status, "duplicate");
      assert.equal(reportableFinding(repeat), false, "It sends no new alert");
      const fresh = again.filter((f) => !f.duplicateOf);
      assert.deepEqual(
        fresh.map((f) => f.title),
        ["Prices ignore the currency"],
        "The limit counts only new bugs",
      );
      assert(reportableFinding(fresh[0]!));

      const separate = await groupFinding(store, repeat.id, {
        duplicateOf: null,
        reason: "A different filter.",
      });
      assert.equal(separate.duplicateOf, undefined);
      assert.equal(separate.status, "suspected");
      assert(reportableFinding(separate), "It is an open bug again");
      const linked = await groupFinding(store, repeat.id, {
        duplicateOf: filter.id,
        reason: "The same filter after all.",
      });
      assert.equal(linked.status, "duplicate");
      assert.equal(linked.duplicateOf, filter.id);
      await assert.rejects(
        groupFinding(store, repeat.id, {
          duplicateOf: foreign.id,
          reason: "Another project",
        }),
        /same project/,
      );

      assert.deepEqual(
        await save([
          { title: "No Runs tab on phones", duplicateOf: accepted.id },
        ]),
        [],
        "Accepted behavior is not reported again",
      );

      for (const id of [randomUUID(), foreign.id, repeat.id]) {
        const [finding] = await save([
          { title: `Checkout fails ${id}`, duplicateOf: id },
        ]);
        assert(finding, "The report is kept");
        assert.notEqual(finding.duplicateOf, foreign.id);
        assert.equal(
          finding.duplicateOf,
          id === repeat.id ? filter.id : undefined,
        );
      }

      // A completed fix check marked this bug as fixed. Now it is back.
      const settled = await known("Checkout charges twice");
      await makeRun({
        state: "completed",
        fixCheck: { findingId: settled.id } as Run["fixCheck"],
        fixResult: {
          status: "fixed",
          evidenceId: randomUUID(),
          observedAt: new Date().toISOString(),
        },
      });
      const fourth = await start();
      assert.match(
        fourth.input,
        new RegExp(`${settled.id}[^}]*"resolution":"fixed"`),
      );
      const [returned] = await save([
        { title: "Customers are billed two times", duplicateOf: settled.id },
      ]);
      assert.equal(returned!.duplicateOf, settled.id);
      assert.equal(returned!.regressionOf, settled.id);
      assert(
        reportableFinding(returned!),
        "A bug that came back sends an alert",
      );

      const oldFormat = JSON.parse(
        JSON.stringify({ findings: [], blockers: [] }),
      );
      assert.deepEqual(
        parseAutonomousReport(JSON.stringify(oldFormat), 2),
        oldFormat,
      );
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/known-bugs.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --import ./test/offline-openai.ts --test test/known-bugs.test.ts",
            knownBugs: 32,
            addedCharacters: third.input.length - first.input.length,
            saved: again.map((f) => ({
              title: f.title,
              status: f.status,
              repeats: f.duplicateOf ? "The brand filter shows nothing" : null,
            })),
          },
          null,
          2,
        ) + "\n",
      );
    } finally {
      storage.close();
      storage.closeAllConnections();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
