import { notFound } from "next/navigation";
import { readCiRuns } from "../../../src/ci-runs.ts";
import { identityKind } from "../../../src/identity.ts";
import { PostgresStore } from "../../../src/postgres.ts";
import AdminCi from "../../../web/admin-ci.tsx";
import { adminOwner } from "../access.ts";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Lux · CI",
  robots: { index: false, follow: false },
};

export default async function Page() {
  if (identityKind() !== "clerk") notFound();
  const owner = await adminOwner();
  if (!owner) return null;
  // The first paint has the saved runs. The browser then asks for newer ones.
  const initial = await readCiRuns(
    new PostgresStore(owner),
    { limit: 500 },
    undefined,
    { saved: true },
  ).catch(() => null);
  return <AdminCi initial={initial} />;
}
