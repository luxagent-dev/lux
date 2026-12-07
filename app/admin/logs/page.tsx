import { csrf } from "../../../src/hosted-api.ts";
import { operatorLogsStatus } from "../../../src/operator-logs.ts";
import { adminOwner } from "../access.ts";
import Admin from "../../../web/admin.tsx";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Lux · Logs",
  robots: { index: false, follow: false },
};

export default async function Page() {
  const owner = await adminOwner();
  if (!owner) return null;
  return <Admin csrf={csrf(owner)} logs={operatorLogsStatus()} />;
}
