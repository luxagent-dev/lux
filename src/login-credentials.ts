import { ensure, loginCredentialsSchema, loginUpdateSchema } from "./domain.ts";
import type { LoginCredentials } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { seal, unseal } from "./secrets.ts";
import { runsCleanup } from "./customer-lifecycle.ts";
import type { Run } from "./domain.ts";

export const LOGIN_CREDENTIAL = "login";

export async function readLogin(store: PostgresStore, projectId: string) {
  const rows = await store.query(
    "SELECT value FROM lux_secrets WHERE owner=$1 AND project_id=$2 AND name=$3",
    [store.owner, projectId, LOGIN_CREDENTIAL],
  );
  return rows.rows[0]
    ? loginCredentialsSchema.parse(
        JSON.parse(
          unseal(rows.rows[0].value, `${store.owner}:${projectId}:login`),
        ),
      )
    : undefined;
}

export async function saveLogin(
  store: PostgresStore,
  projectId: string,
  input?: unknown,
) {
  // Only totpSecret adds an authenticator to the saved login, so an agent can
  // enroll two-factor sign-in without handling the password.
  const update =
    input === undefined ? undefined : loginUpdateSchema.parse(input);
  return store.transaction(async () => {
    let login: LoginCredentials | undefined;
    if (update?.username !== undefined) login = update as LoginCredentials;
    else if (update) {
      const saved = await readLogin(store, projectId);
      ensure(saved, "Save a username and password before adding totpSecret.");
      login = { ...saved, totpSecret: update.totpSecret };
    }
    await store.get("project", projectId);
    const jobs = await store.query(
      `SELECT 1 FROM lux_jobs j JOIN lux_records r ON r.id=j.run_id AND r.owner=j.owner AND r.kind='run'
       WHERE j.owner=$1 AND r.data->'snapshot'->'project'->>'id'=$2 AND j.state<>'retired' LIMIT 1`,
      [store.owner, projectId],
    );
    ensure(
      !jobs.rowCount &&
        !(await store.active()).some(
          (run) => run.snapshot.project.id === projectId,
        ),
      "Stop this project's runs and wait for worker cleanup before changing its login credentials.",
      409,
    );
    const runs = (
      await store.query(
        "SELECT data FROM lux_records WHERE owner=$1 AND kind='run' AND data#>>'{snapshot,project,id}'=$2",
        [store.owner, projectId],
      )
    ).rows.map(({ data }) => data as Run);
    ensure(
      (await runsCleanup(store, runs)).every(
        (report) => report.cleanupComplete,
      ),
      "Finish resource and session cleanup before changing login credentials.",
      409,
    );
    if (login)
      await store.query(
        "INSERT INTO lux_secrets VALUES($1,$2,$3,$4) ON CONFLICT(owner,project_id,name) DO UPDATE SET value=EXCLUDED.value",
        [
          store.owner,
          projectId,
          LOGIN_CREDENTIAL,
          seal(JSON.stringify(login), `${store.owner}:${projectId}:login`),
        ],
      );
    else
      await store.query(
        "DELETE FROM lux_secrets WHERE owner=$1 AND project_id=$2 AND name=$3",
        [store.owner, projectId, LOGIN_CREDENTIAL],
      );
    return { configured: Boolean(login) };
  });
}
