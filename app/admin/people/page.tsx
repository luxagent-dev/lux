import { notFound } from "next/navigation";
import { identityKind } from "../../../src/identity.ts";
import { adminOwner } from "../access.ts";
import AdminPeople from "../../../web/admin-people.tsx";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Lux · People",
  robots: { index: false, follow: false },
};

// The accounts on a self-hosted server. Hosted Lux manages people in Clerk.
export default async function Page() {
  if (identityKind() !== "local") notFound();
  if (!(await adminOwner())) return null;
  const { listPeople } = await import("../../../src/local-accounts.ts");
  const { ssoSettings } = await import("../../../src/local-sso.ts");
  const sso = ssoSettings();
  return (
    <AdminPeople
      people={await listPeople()}
      sso={sso && { name: sso.name, required: sso.required }}
    />
  );
}
