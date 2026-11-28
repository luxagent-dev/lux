import { reencryptApiCredentials } from "../src/api-credentials.ts";
import { reencryptFiles } from "../src/project-files.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { ensure } from "../src/domain.ts";

// Run with the new LUX_ENCRYPTION_KEY and old keys in
// LUX_ENCRYPTION_PREVIOUS_KEYS. An account transaction makes retries safe.
// Keep old keys while any legacy credentials or recoverable backups need them.
const owner = process.argv[2];
ensure(owner, "Provide the account owner to rotate.");
try {
  const store = new PostgresStore(owner);
  const result = await store.transaction(async () => ({
    ...(await reencryptApiCredentials(store)),
    filesRotated: (await reencryptFiles(store)).rotated,
  }));
  console.log(JSON.stringify(result));
} finally {
  await database().end();
}
