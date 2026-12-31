import { csrf } from "../../../src/hosted-api.ts";
import { knownEmails } from "../../../src/operator-admins.ts";
import { readPlatformLimits } from "../../../src/operator-limits.ts";
import { PostgresStore } from "../../../src/postgres.ts";
import { adminOwner } from "../access.ts";
import AdminLimits from "../../../web/admin-limits.tsx";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Lux · Limits",
  robots: { index: false, follow: false },
};

export default async function Page() {
  const owner = await adminOwner();
  if (!owner) return null;
  const view = await readPlatformLimits(new PostgresStore(owner));
  return (
    <AdminLimits
      owner={owner}
      csrf={csrf(owner)}
      view={view}
      people={Object.fromEntries(
        await knownEmails([
          ...new Set(view.changes.flatMap(({ userId }) => userId || [])),
        ]),
      )}
    />
  );
}
