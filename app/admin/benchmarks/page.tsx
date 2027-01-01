import { csrf } from "../../../src/hosted-api.ts";
import { notFound } from "next/navigation";
import { readBenchmarks } from "../../../src/benchmarks.ts";
import { identityKind } from "../../../src/identity.ts";
import { PostgresStore } from "../../../src/postgres.ts";
import AdminBenchmarks from "../../../web/admin-benchmarks.tsx";
import { adminOwner } from "../access.ts";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Lux · Benchmarks",
  robots: { index: false, follow: false },
};

export default async function Page() {
  if (identityKind() !== "clerk") notFound();
  const owner = await adminOwner();
  if (!owner) return null;
  return (
    <AdminBenchmarks
      key={owner}
      owner={owner}
      csrf={csrf(owner)}
      data={await readBenchmarks(new PostgresStore(owner))}
    />
  );
}
