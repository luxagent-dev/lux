import { notFound } from "next/navigation";
import { csrf } from "../../../src/hosted-api.ts";
import { identityKind } from "../../../src/identity.ts";
import { operatorRole } from "../../../src/operator-access.ts";
import { readAccountDirectory } from "../../../src/operator-accounts.ts";
import { PostgresStore } from "../../../src/postgres.ts";
import { adminOwner } from "../access.ts";
import AdminAccounts from "../../../web/admin-accounts.tsx";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Lux · Accounts",
  robots: { index: false, follow: false },
};

// Every account on hosted Lux. A self-hosted server has People instead.
export default async function Page() {
  if (identityKind() === "local") notFound();
  const owner = await adminOwner();
  if (!owner) return null;
  const store = new PostgresStore(owner);
  const [role, directory] = await Promise.all([
    operatorRole(store),
    readAccountDirectory(store),
  ]);
  return (
    <AdminAccounts
      owner={owner}
      csrf={csrf(owner)}
      canChange={role === "owner" || role === "admin"}
      {...directory}
    />
  );
}
