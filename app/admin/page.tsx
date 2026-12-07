import { PostgresStore } from "../../src/postgres.ts";
import { readOperatorOverview } from "../../src/operator-overview.ts";
import { adminOwner } from "./access.ts";
import { OVERVIEW_WINDOWS } from "../../src/operational-log-inputs.ts";
import AdminOverview from "../../web/admin-overview.tsx";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Lux · Overview",
  robots: { index: false, follow: false },
};

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const owner = await adminOwner();
  if (!owner) return null;
  const { window } = await searchParams;
  // The first paint has data. A failure here leaves loading to the browser.
  const initial = await readOperatorOverview(
    new PostgresStore(owner),
    typeof window === "string" && window in OVERVIEW_WINDOWS ? { window } : {},
  ).catch(() => null);
  return <AdminOverview initial={initial} />;
}
