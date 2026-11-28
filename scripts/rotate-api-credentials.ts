import { reencryptApiCredentials } from "../src/api-credentials.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { ensure } from "../src/domain.ts";

// Run with the new LUX_ENCRYPTION_KEY and old keys in
// LUX_ENCRYPTION_PREVIOUS_KEYS. An account transaction makes retries safe.
// Keep old keys while any legacy credentials or recoverable backups need them.
const owner = process.argv[2];
ensure(owner, "Provide the account owner to rotate.");
try {
  console.log(
    JSON.stringify(await reencryptApiCredentials(new PostgresStore(owner))),
  );
} finally {
  await database().end();
}
