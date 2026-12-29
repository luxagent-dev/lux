// Failures: saving a finished run's files and report loads every step of the
// run, again and again, although it needs only what the tools saved; a file is
// saved twice; the limits on files or pictures forget earlier ones; the
// provider's diagnostics are saved twice, or lose their links to a failure.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import { captureProviderDiagnostics } from "../src/traces.ts";
import { listGeneratedFiles } from "../src/generated-files.ts";
import type { AgentsAPI } from "../src/provider.ts";
import type { Run } from "../src/domain.ts";

test(
  "saving a finished run's files does not load its steps",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const run = {
      id: randomUUID(),
      sessionId: "session",
      state: "stopping",
      phase: "explore",
      createdAt: new Date().toISOString(),
      snapshot: { project: { origin: "https://shop.test" }, agent: {} },
      blockers: ["Sign-in failed."],
    } as unknown as Run;
    const save = (kind: string, data: Record<string, unknown>) =>
      pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [store.owner, kind, data.id, data],
      );
    await save("run", run as unknown as Record<string, unknown>);
    await pool.query(
      `INSERT INTO lux_records(owner,kind,id,data)
       SELECT $1,'evidence',id,jsonb_build_object('id',id,'runId',$2::text,'phase','explore',
         'kind','trace','contextId','main','action','{}'::jsonb,'observation',jsonb_build_object('body','step'),
         'trace',jsonb_build_object('source','step:'||i,'sessionId','session','name','Step','type','tool'))
       FROM (SELECT gen_random_uuid() id,i FROM generate_series(1,500) i) steps`,
      [store.owner, run.id],
    );
    let rows = 0;
    const query = store.query.bind(store);
    t.mock.method(store, "query", async (...args: Parameters<typeof query>) => {
      const result = await query(...args);
      if (/^\s*SELECT/i.test(args[0])) rows += result.rowCount || 0;
      return result;
    });
    const outputs: Record<string, Buffer> = {
      "/workspace/outputs/files/report.csv": Buffer.from("a,b"),
      "/workspace/outputs/failure-context.json": Buffer.from("{}"),
      "/workspace/outputs/failure-screenshot.png": Buffer.from([
        137, 80, 78, 71, 13, 10, 26, 10,
      ]),
    };
    let diagnostics = 0;
    const api = {
      listArtifacts: async () => ({
        data: Object.entries(outputs).map(([path, bytes]) => ({
          id: path,
          path,
          session_id: "session",
          turn_id: "turn",
          size_bytes: bytes.length,
        })),
      }),
      artifactFile: async (_: string, __: string, path: string) =>
        outputs[path],
      listDiagnostics: async () => {
        diagnostics++;
        return { data: [{ id: "trace" }] };
      },
    } as unknown as AgentsAPI;
    const finish = async () => {
      await retainNativeArtifacts(store, run, api, "turn", [], false);
      await captureProviderDiagnostics(store, run, api, "session", []);
    };
    const saved = async () =>
      (
        await pool.query(
          "SELECT data FROM lux_records WHERE owner=$1 AND kind='evidence' AND data->'trace'->>'name' IS DISTINCT FROM 'Step' ORDER BY sequence",
          [store.owner],
        )
      ).rows.map((row) => row.data);
    try {
      await finish();
      assert(rows < 60, `${rows} rows read`);
      const first = await saved();
      assert.deepEqual(
        first.map((item) => item.action.path ?? item.trace.name).toSorted(),
        [...Object.keys(outputs), "Provider diagnostics"].toSorted(),
      );
      const full = await store.get("evidence", first.at(-1).id);
      const { failureContext, screenshot } = JSON.parse(full.observation.body!);
      const id = (path: string) =>
        first.find((item) => item.action.path === path).id;
      assert.equal(
        failureContext,
        id("/workspace/outputs/failure-context.json"),
      );
      assert.equal(screenshot, id("/workspace/outputs/failure-screenshot.png"));

      // A second pass keeps what is saved, and still counts earlier files.
      for (let index = 1; index <= 5; index++)
        outputs[`/workspace/outputs/files/more-${index}.csv`] =
          Buffer.from("c");
      rows = 0;
      await finish();
      assert(rows < 100, `${rows} rows read again`);
      assert.equal(diagnostics, 1);
      assert.equal((await listGeneratedFiles(store, run.id)).length, 4);
      assert.equal((await saved()).length, 7);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
