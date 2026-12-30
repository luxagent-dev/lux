import { notFound } from "next/navigation";
import { csrf } from "../../../src/hosted-api.ts";
import { identityKind } from "../../../src/identity.ts";
import { readOperators } from "../../../src/operator-admins.ts";
import { PostgresStore } from "../../../src/postgres.ts";
import { adminOwner } from "../access.ts";
import AdminOperators from "../../../web/admin-operators.tsx";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Lux · Admins",
  robots: { index: false, follow: false },
};

// Who can open /admin on hosted Lux. A self-hosted server has People instead.
export default async function Page() {
  if (identityKind() === "local") notFound();
  const owner = await adminOwner();
  if (!owner) return null;
  return (
    <AdminOperators
      owner={owner}
      csrf={csrf(owner)}
      operators={await readOperators(new PostgresStore(owner))}
    />
  );
}
