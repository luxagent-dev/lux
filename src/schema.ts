import { UserError } from "./domain.ts";

export const SCHEMA_VERSION = 122;

export class DatabaseMigrationError extends UserError {
  readonly code = "database_migration_required";
  constructor(version?: number) {
    super(
      version === undefined
        ? "Database setup is incomplete. Run bun run migrate."
        : `Database migration ${SCHEMA_VERSION} is required; found ${version}. Run bun run migrate.`,
      503,
    );
  }
}

const checks = new WeakMap<object, Promise<void>>();
type SchemaStore = {
  pool: object;
  query(sql: string): Promise<{ rows: { version?: unknown }[] }>;
};

export async function requireCurrentSchema(store: SchemaStore) {
  let check = checks.get(store.pool);
  if (!check) {
    check = (async () => {
      let version = 0;
      try {
        const value = Number(
          (
            await store.query(
              "SELECT COALESCE(max(version),0)::int AS version FROM lux_migrations",
            )
          ).rows[0]?.version,
        );
        version = Number.isInteger(value) && value >= 0 ? value : 0;
      } catch (error) {
        if ((error as { code?: string }).code !== "42P01") throw error;
      }
      if (version < SCHEMA_VERSION) throw new DatabaseMigrationError(version);
    })();
    checks.set(store.pool, check);
  }
  try {
    await check;
  } catch (error) {
    checks.delete(store.pool);
    throw error;
  }
}
