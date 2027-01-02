// A dispatch from another branch or a change to the general CI runner must
// never send either maintenance job to a shared worker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

function maintenanceJob(workflow: string, name: string) {
  const { jobs } = parse(
    readFileSync(`.github/workflows/${workflow}.yml`, "utf8"),
  );
  assert.deepEqual(Object.keys(jobs), [name]);
  assert.deepEqual(jobs[name]["runs-on"], {
    group: "lux-maintenance",
    labels: "lux-mini-maintenance",
  });
  return jobs[name];
}

test("backups require main and the backup switch", () => {
  const backup = maintenanceJob("database-backup", "backup");
  assert.equal(
    backup.if,
    "github.ref == 'refs/heads/main' && vars.LUX_DATABASE_BACKUP_ENABLED == 'true'",
  );
});

test("release sealing requires main and the production environment", () => {
  const seal = maintenanceJob("queue-secrets", "seal");
  assert.equal(seal.if, "github.ref == 'refs/heads/main'");
  assert.equal(seal.environment, "Production");
});
